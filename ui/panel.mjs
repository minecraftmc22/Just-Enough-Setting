// mods/Just-Enough-Setting/ui/panel.mjs
// 模组自己的设置面板。
//
// 同一份界面挂三处：
//   - settingsSections 的 settingsPanel：模组管理面板里展开这个模组就能看到（variant 'section'，
//     不分栏，所有区块竖着排）；
//   - homeTabs：首页导航里的整页（v1.4 起取代原来的 playerPanelTabs，variant 'page'），空间最宽裕，
//     folium.ui.openHomeTab('remote') 打开。整页顶部还会挂上「手机遥控」那一块；
//   - playerPanelTabs：播放页右侧面板里的标签页（v1.9.5 又挂回来，variant 'tab'），和整页同一套
//     分栏界面，只是收窄成一列、打开默认停在「一起听」；标题旁有直达整页的按钮。
//
// 值的真源始终是宿主的参数（settingsSections.settings + params）：面板只负责画法，
// 所有写入都经 controller → params.set，因此持久化、校验、随「视觉配置」导入导出都由宿主承担。
//
// 重画策略：结构性重画只发生在「不是自己写进去的」配置变化上（预设、导入、重置、命令面板）。
// 自己写进去的值会同步记进 renderedSignature，于是不会反过来把正在输入的自定义文本框拆掉。

// 同级导入带上入口的 ?v=<内容摘要>：渲染进程的 ES 模块表按完整 URL 缓存，相对导入解析出来的 URL
// 会丢掉查询串，改完代码重载模组时会命中旧模块。详见 client.mjs 顶部说明。
const VERSION = new URL(import.meta.url).search;

const {
  MOD_VERSION, PHONE_TARGETS, PRESETS, HOME_TAB_ID,
  compareVersion, configFileName, diffConfig, parseConfig,
} = await import(`../lib/config.mjs${VERSION}`);
const { createTranslator, pickLabel } = await import(`../lib/i18n.mjs${VERSION}`);
const {
  TOKENS, copyText, createButton, createButtonRow, createConfirmButton, createDisclosure,
  createSection, createSelect, createSlider, createSwitch, createTextarea, debounce, el,
} = await import(`./dom.mjs${VERSION}`);
const { createDiagnosticsView } = await import(`./diagnostics.mjs${VERSION}`);
const { createFragmentList } = await import(`./fragment-list.mjs${VERSION}`);
const { getAddonRegistry } = await import(`../lib/addons.mjs${VERSION}`);
const { createRemoteSection } = await import(`./remote-section.mjs${VERSION}`);
const { createLyricWsSection } = await import(`../lyric-ws/section.mjs${VERSION}`);
const { createTogetherSection } = await import(`./together-section.mjs${VERSION}`);
const { createDevicesSection } = await import(`./devices.mjs${VERSION}`);
const { createSectionNav } = await import(`./section-nav.mjs${VERSION}`);

// 「一起听」的渲染桥：并行开发或精简构建里可能还没有 lib/together-bridge.mjs，
// 这时区块仍会挂出来（只显示状态与提示），不会拖垮整个设置面板。
let getTogetherBridge = null;
try {
  const togetherBridgeModule = await import(`../lib/together-bridge.mjs${VERSION}`);
  if (typeof togetherBridgeModule.getTogetherBridge === 'function') {
    getTogetherBridge = togetherBridgeModule.getTogetherBridge;
  }
} catch (error) {
  console.warn('[jes] together bridge module is unavailable', error);
}

const formatSeconds = (value) => `${value >= 0 ? '+' : ''}${Number(value).toFixed(2)} s`;

const configSignature = (config) => JSON.stringify([config.layout, config.options]);

/** 上次在整页里看的那一栏：重开面板还停在那一栏，不用重新找。 */
let lastPageCategory = 'remote';
/** 播放器面板标签页自己记的那一栏：打开默认停在「一起听」，不和整页的停留栏混用。 */
let lastTabCategory = 'together';

/** 焦点在不在自己这块界面里：在的话，外部改动也只刷新文本，不重建 DOM。 */
const isFocusedInside = (root) => {
  const scope = root.getRootNode();
  const active = scope && 'activeElement' in scope ? scope.activeElement : null;
  const focused = active ?? document.activeElement;
  return Boolean(focused && focused !== document.body && root.contains(focused));
};

export const createPanelMount = ({ folium, controller, variant = 'section' }) => (container, ctx) => {
  const locale = ctx?.locale ?? document.documentElement.lang ?? navigator.language ?? 'en';
  const t = createTranslator(locale);
  const state = controller.getConfig();

  // 'page'（首页整页）与 'tab'（播放页面板标签页）都带标题、都分栏。面板标签页只有约 336px 宽、
  // 高度随内容，滚动由宿主面板的滚动容器负责，所以它不给自己设高度（吸顶导航也以那个容器为基准）。
  const wide = variant === 'tab' || variant === 'page';
  const root = el('div', wide
    ? {
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
      ...(variant === 'page' ? { height: '100%', overflowY: 'auto' } : {}),
      padding: variant === 'page' ? '22px 26px 40px' : '14px 16px',
      boxSizing: 'border-box',
      fontFamily: TOKENS.font,
      fontSize: '12px',
      lineHeight: '1.5',
    }
    : {
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
      padding: '2px 0',
      fontFamily: TOKENS.font,
      fontSize: '12px',
      lineHeight: '1.5',
    });

  const toast = (message, type = 'info') => {
    try {
      folium.ui.toast(message, { type, durationMs: 2200 });
    } catch { /* 提示条失败不影响设置本身 */ }
  };

  let renderedSignature = configSignature(state);
  const cleanups = [];

  // 整页与面板标签页都是「导航栏 + 单栏内容」：所有区块先挂到 contentHost，最后由下面的分栏逻辑
  // 分别搬进各自那一栏。设置面板（variant=section）不分栏，contentHost 直接就是 root。
  const paged = variant === 'page' || variant === 'tab';
  const contentHost = paged
    ? el('div', { display: 'flex', flexDirection: 'column', gap: '12px' })
    : root;

  // 自己写进去的值同步记账，避免 params 回调把它当成外部改动再重建一次 DOM。
  const commitLocal = (action) => {
    action();
    renderedSignature = configSignature(controller.getConfig());
  };

  // 滑杆拖动会连发 input 事件，而宿主每次写入都要落盘：节流到 6Hz 左右，拖动依然跟手。
  const persistNumber = debounce((key, value) => {
    commitLocal(() => controller.setOption(key, value));
  }, 150);
  cleanups.push(() => persistNumber.cancel());

  /** 当前选中的分栏 id：分栏导航建好后有值，标题旁的「在首页打开」靠它让整页开在同一栏。 */
  let activeCategory = null;
  if (wide) {
    const title = el('div', { fontSize: variant === 'page' ? '20px' : '14px', fontWeight: '600' }, t('panel.title'));
    const subtitle = el('div', { fontSize: '11px', opacity: TOKENS.muted },
      t(variant === 'page' ? 'panel.subtitle' : 'panel.subtitleCompact'));
    if (variant === 'page') {
      root.append(el('div', { display: 'flex', flexDirection: 'column', gap: '2px' }, title, subtitle));
    } else {
      // 面板里地方窄：编排、导入导出这些在整页做更顺手，标题旁给一个直达整页的入口。
      const openHomePageButton = createButton({
        label: t('panel.openHomePage'),
        onClick: () => {
          if (activeCategory) lastPageCategory = activeCategory;
          try {
            folium.ui.openHomeTab(HOME_TAB_ID);
          } catch (error) {
            toast(t('panel.openHomePageFailed'), 'error');
            console.warn('[jes] could not open the home page tab', error);
          }
        },
      });
      openHomePageButton.style.flex = '0 0 auto';
      root.append(
        el('div', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' },
          title, openHomePageButton),
        subtitle,
      );
    }
  }

  // 整页与面板标签页顶部挂「手机遥控」：开关、二维码、配对码、设备列表都在这里。
  // 它自己管生命周期（轮询状态、倒计时），dispose 时一并收掉。
  let remoteSection = null;
  let togetherSection = null;
  if (paged) {
    remoteSection = createRemoteSection({ folium, t, toast });
    cleanups.push(() => remoteSection.dispose());
    contentHost.append(remoteSection.root);
    // 「一起听」：登录、大厅、房间、好友、私信、歌单、历史、通知与诊断都在这一块里。
    // 桥与 client.mjs 共享同一个单例（getTogetherBridge），不会重复订阅事件。
    let togetherBridge = null;
    if (getTogetherBridge) {
      try {
        togetherBridge = getTogetherBridge({ folium, log: folium.log });
      } catch (error) {
        console.warn('[jes] together bridge could not be created', error);
      }
    }
    // 面板标签页里这一块用紧凑布局（单列、标题缩小），规则在 together-style.mjs 的 .is-compact 下。
    togetherSection = createTogetherSection({ folium, t, toast, bridge: togetherBridge, compact: variant === 'tab' });
    cleanups.push(() => togetherSection.dispose());
    contentHost.append(togetherSection.root);
  } else {
    // 设置面板里没有整页那块遥控区（开关、二维码在首页的 JES 页面），但「删掉一台手机」
    // 不该只有整页能做：在模组设置的第一屏挂一个只列设备的区块。
    const devicesSection = createDevicesSection({ folium, t, toast });
    cleanups.push(() => devicesSection.dispose());
    contentHost.append(devicesSection.root);
  }

  // 歌词 WebSocket：开关 / 端口 / 实时预览 / 协议说明。分栏形态单独成栏，平铺形态排在手机端之后。
  const lyricWsSection = createLyricWsSection({ folium, controller, t, toast });
  cleanups.push(() => lyricWsSection.dispose());
  if (paged) contentHost.append(lyricWsSection.root);

  // ---------------------------------------------------------------- 接管同意
  //
  // 系统媒体三行与窗口标题都是 Folia 自己的界面状态，不是它给模组的接口。所以这两条输出
  // 默认一次都不碰：只有用户在这里点过同意，controller 才会去装拦截、写标题。
  // 撤销会把原型方法、宿主发布过的三行与标题一起还原。
  const consentSection = createSection(t('group.consent'), t('consent.hint'));
  let renderedConsent = controller.getHostConsent();
  /** 开关行，键 → 控件。先占位：renderConsent 在开关造出来之前就要跑一次。 */
  let switchByKey = new Map();
  /** 只有这些开关写的是宿主的状态，没同意时置灰。HUD 是模组自己的层，不受影响。 */
  const HOST_SWITCH_KEYS = ['enabled', 'sendArtwork', 'pageTitleEnabled'];

  /** 同意状态 → 这一块的字与按钮。两处挂载（设置区 / 播放器面板）都靠它保持一致。 */
  function renderConsent() {
    const granted = controller.getHostConsent();
    renderedConsent = granted;
    consentSection.body.replaceChildren();
    consentSection.body.append(el('div', {
      fontSize: '11px',
      lineHeight: '1.55',
      opacity: granted ? '0.9' : TOKENS.muted,
    }, granted ? t('consent.granted') : t('consent.denied')));
    if (!granted) {
      ['consent.point1', 'consent.point2', 'consent.point3'].forEach((key) => {
        consentSection.body.append(el('div', { fontSize: '11px', lineHeight: '1.55', opacity: TOKENS.muted }, t(key)));
      });
    }
    consentSection.body.append(createButtonRow(createConfirmButton({
      label: granted ? t('consent.revoke') : t('consent.grant'),
      confirmLabel: granted ? t('consent.revokeConfirm') : t('consent.grantConfirm'),
      onConfirm: () => {
        const stored = controller.setHostConsent(!granted);
        toast(
          stored ? t(granted ? 'consent.revokedToast' : 'consent.grantedToast') : t('consent.notStored'),
          stored ? 'success' : 'error',
        );
        renderConsent();
        renderFromConfig(controller.getConfig());
      },
    })));
    syncSwitchGates();
  }

  renderConsent();
  contentHost.append(consentSection.root);

  // ---------------------------------------------------------------- 开关
  const switchSpecs = [
    { key: 'enabled', label: t('option.enabled'), description: t('option.enabledHint') },
    { key: 'sendArtwork', label: t('option.artwork'), description: t('option.artworkHint') },
    { key: 'pageTitleEnabled', label: t('option.pageTitle'), description: t('option.pageTitleHint') },
    { key: 'hudEnabled', label: t('option.hud'), description: t('option.hudHint') },
  ];
  const switches = switchSpecs.map((spec) => createSwitch({
    label: spec.label,
    description: spec.description,
    checked: state.options[spec.key],
    onChange: (value) => commitLocal(() => controller.setOption(spec.key, value)),
  }));
  switchByKey = new Map(switchSpecs.map((spec, index) => [spec.key, switches[index]]));

  /** 没同意时，写宿主的那三个开关不吃指针、压暗——拖了没反应比让人以为生效要好。 */
  function syncSwitchGates() {
    const granted = controller.getHostConsent();
    HOST_SWITCH_KEYS.forEach((key) => {
      const item = switchByKey.get(key);
      if (!item) return;
      item.root.style.opacity = granted ? '1' : '0.45';
      item.root.style.pointerEvents = granted ? '' : 'none';
    });
  }
  const switchesSection = createSection(t('group.switches'));
  switches.forEach((item) => switchesSection.body.append(item.root));
  contentHost.append(switchesSection.root);
  syncSwitchGates();

  // ---------------------------------------------------------------- 歌词同步
  const syncSection = createSection(t('group.lyricSync'));
  const modeSelect = createSelect({
    label: t('option.syncMode'),
    value: state.options.lyricSyncMode,
    options: [
      { value: 'auto', label: t('option.syncAuto') },
      { value: 'manual', label: t('option.syncManual') },
    ],
    onChange: (value) => {
      commitLocal(() => controller.setOption('lyricSyncMode', value));
      syncOffsetRows(controller.getConfig());
    },
  });
  const autoSlider = createSlider({
    label: t('option.autoBaseline'),
    description: t('option.autoBaselineHint'),
    value: state.options.autoBaselineSeconds,
    min: -1,
    max: 1,
    step: 0.05,
    format: formatSeconds,
    // 拖动过程中就写回（节流），落地后 commitLocal 会记下签名，不会反过来重建正在拖的滑杆。
    onChange: (value) => persistNumber('autoBaselineSeconds', value),
  });
  const manualSlider = createSlider({
    label: t('option.manualOffset'),
    description: t('option.manualOffsetHint'),
    value: state.options.manualOffsetSeconds,
    min: -3,
    max: 3,
    step: 0.05,
    format: formatSeconds,
    onChange: (value) => persistNumber('manualOffsetSeconds', value),
  });
  syncSection.body.append(modeSelect.root, autoSlider.root, manualSlider.root);
  contentHost.append(syncSection.root);

  // 只有当前模式那根滑杆可用：另一根留在原地但不吃指针，避免「拖了没反应」。
  const syncOffsetRows = (config) => {
    modeSelect.setValue(config.options.lyricSyncMode);
    autoSlider.setValue(config.options.autoBaselineSeconds);
    manualSlider.setValue(config.options.manualOffsetSeconds);
    const manual = config.options.lyricSyncMode === 'manual';
    [[autoSlider, manual], [manualSlider, !manual]].forEach(([slider, dimmed]) => {
      slider.root.style.opacity = dimmed ? '0.45' : '1';
      slider.root.style.pointerEvents = dimmed ? 'none' : '';
    });
  };
  syncOffsetRows(state);

  // ---------------------------------------------------------------- 编排
  const persistLayout = debounce((nextLayout) => {
    // 编排是整块写回的（一个参数），一样节流；拖动排序和增删本身不会连发。
    commitLocal(() => controller.setLayout(nextLayout));
  }, 0);
  cleanups.push(() => persistLayout.cancel());

  const lists = [];
  const createTargetBlock = (target) => {
    const list = createFragmentList({
      folium,
      t,
      target,
      fragments: state.layout[target],
      getContext: () => controller.getContext(),
      onChange: (fragments) => {
        persistLayout({ ...controller.getConfig().layout, [target]: fragments });
      },
    });
    lists.push(list);
    return el('div', { display: 'flex', flexDirection: 'column' },
      el('div', { fontSize: '11px', fontWeight: '600' }, t(`target.${target}`)),
      el('div', { fontSize: '10px', opacity: TOKENS.muted, marginBottom: '5px' }, t(`target.${target}Hint`)),
      list.root);
  };

  const smtcSection = createSection(t('group.smtc'), t('hint.allEmpty'));
  ['smtcTitle', 'smtcArtist', 'smtcAlbum'].forEach((target) => smtcSection.body.append(createTargetBlock(target)));
  contentHost.append(smtcSection.root);

  const pageTitleSection = createSection(t('group.pageTitle'));
  pageTitleSection.body.append(createTargetBlock('pageTitle'));
  contentHost.append(pageTitleSection.root);

  // ---------------------------------------------------------------- 手机端
  //
  // 这三行不进系统媒体：它们随播放状态下发给手机 App（remote-bridge.mjs 渲染后放进 state.phone），
  // 手机用它画自己的媒体通知与锁屏卡片。片段引擎只有这一份，所以「电脑上预览到的」就是「手机上看到的」。
  const phoneSection = createSection(t('group.phone'), t('group.phoneHint'));
  const phoneSwitchSpecs = [
    { key: 'phoneEnabled', label: t('option.phoneEnabled'), description: t('option.phoneEnabledHint') },
    { key: 'phoneArtwork', label: t('option.phoneArtwork'), description: t('option.phoneArtworkHint') },
  ];
  const phoneSwitches = phoneSwitchSpecs.map((spec) => createSwitch({
    label: spec.label,
    description: spec.description,
    checked: state.options[spec.key],
    onChange: (value) => commitLocal(() => controller.setOption(spec.key, value)),
  }));
  phoneSwitches.forEach((item) => phoneSection.body.append(item.root));
  PHONE_TARGETS.forEach((target) => phoneSection.body.append(createTargetBlock(target)));
  contentHost.append(phoneSection.root);
  if (!paged) contentHost.append(lyricWsSection.root);

  // ---------------------------------------------------------------- 附加组件
  // 配套模组（例如 Just-Enough-Setting Steam）经附加组件注册表（lib/addons.mjs）往 JES 的设置里
  // 加一栏：这里只负责把容器交出去、收好清理函数，不关心组件里是什么。
  // 平铺变体（模组设置面板）的挂载区在「手机端编排」之后、「快速预设」之前；分栏变体在
  // 下面的分栏导航里为每个组件多出一栏。没装组件时这里什么都不显示，界面与原来一样。
  const addonRegistry = getAddonRegistry();
  const addonCleanups = new Map();
  const addonContainer = el('div', { display: 'flex', flexDirection: 'column', gap: '12px' });
  if (!paged) contentHost.append(addonContainer);

  // ---------------------------------------------------------------- 快速预设
  const presetSection = createSection(t('group.presets'));
  const presetRow = createButtonRow();
  PRESETS.forEach((preset) => {
    const name = pickLabel(preset.label, locale);
    presetRow.append(createButton({
      label: name,
      title: pickLabel(preset.description, locale),
      onClick: () => {
        commitLocal(() => controller.applyPreset(preset.id));
        renderFromConfig(controller.getConfig());
        toast(`${t('message.presetApplied')} · ${name}`, 'success');
      },
    }));
  });
  presetSection.body.append(presetRow);
  contentHost.append(presetSection.root);

  // ---------------------------------------------------------------- 导入 / 导出
  const ioSection = createDisclosure(t('group.io'));
  const exportArea = createTextarea({ value: controller.getConfigText(), rows: 7, readOnly: true });
  const exportInfo = el('div', { fontSize: '10px', opacity: TOKENS.muted });
  const importArea = createTextarea({ value: '', rows: 4, placeholder: t('action.importHint') });
  const fileInput = el('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.style.display = 'none';

  const formatBytes = (bytes) => (bytes < 1024
    ? `${bytes} B`
    : `${(bytes / 1024).toFixed(1)} KB`);

  /**
   * 刷新导出框：展开这一块、点复制、导入完都重新生成一次。
   *
   * 原来只在点「复制」时才取最新配置——用户改完设置直接展开区块看到的是旧文本，
   * 复制走的是新的，两边对不上。
   */
  const refreshExport = () => {
    exportArea.value = controller.getConfigText();
    exportInfo.textContent = t('io.exportInfo', {
      version: MOD_VERSION,
      size: formatBytes(new Blob([exportArea.value]).size),
    });
  };

  /**
   * 导入：先解析 + 对比，再写入。失败给出具体原因（JSON 坏了 / 根节点不是对象），
   * 成功给出「改了几栏编排、几个选项」——不然一份和现在一样的配置导进去，
   * 用户会以为按钮没反应。
   */
  const applyImport = (text) => {
    if (!String(text || '').trim()) {
      toast(t('io.emptyInput'), 'error');
      return false;
    }
    let parsed;
    try {
      parsed = parseConfig(text);
    } catch (error) {
      toast(`${t('message.importFailed')}: ${error?.message ?? error}`, 'error');
      return false;
    }
    const { layoutTargets, optionKeys } = diffConfig(parsed, controller.getConfig());
    try {
      controller.importConfigText(text);
    } catch (error) {
      toast(`${t('message.importFailed')}: ${error?.message ?? error}`, 'error');
      return false;
    }
    renderFromConfig(controller.getConfig());
    refreshExport();

    const changed = layoutTargets.length + optionKeys.length;
    const summary = changed
      ? t('io.importSummary', { layout: layoutTargets.length, options: optionKeys.length })
      : t('io.importNoChange');
    // 来自更新的模组版本：可能有不认识的字段。归一化会兜住，这里只提醒一句。
    const fromVersion = String(parsed?.meta?.modVersion || '');
    toast(
      fromVersion && compareVersion(fromVersion, MOD_VERSION) > 0
        ? `${summary} · ${t('io.importFromNewer', { version: fromVersion })}`
        : summary,
      'success',
    );
    return true;
  };

  const copyButton = createButton({
    label: t('action.copy'),
    onClick: async () => {
      refreshExport();
      const copied = await copyText(exportArea.value, exportArea);
      toast(copied ? t('message.copied') : t('message.copyFailed'), copied ? 'success' : 'error');
    },
  });

  const downloadButton = createButton({
    label: t('action.download'),
    onClick: () => {
      refreshExport();
      const blob = new Blob([exportArea.value], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      // 下载锚点放在自己的容器里点：模组不去碰容器以外的宿主 DOM。
      const anchor = el('a');
      anchor.href = url;
      // 文件名带上版本与日期：连着导几份不会互相覆盖，也一眼看得出是哪台机器的哪一版。
      anchor.download = configFileName();
      anchor.style.display = 'none';
      container.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast(t('message.downloaded'), 'success');
    },
  });

  const importButton = createButton({
    label: t('action.importText'),
    onClick: () => { if (applyImport(importArea.value)) importArea.value = ''; },
  });

  const pickButton = createButton({
    label: t('action.pickFile'),
    onClick: () => fileInput.click(),
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    try {
      applyImport(await file.text());
    } catch (error) {
      toast(`${t('message.fileFailed')}: ${error?.message ?? error}`, 'error');
    } finally {
      // 允许连续导入同一个文件。
      fileInput.value = '';
    }
  });

  const resetButton = createConfirmButton({
    label: t('action.reset'),
    confirmLabel: t('action.resetConfirm'),
    onConfirm: () => {
      commitLocal(() => controller.resetConfig());
      renderFromConfig(controller.getConfig());
      refreshExport();
      toast(t('message.reset'), 'success');
    },
  });

  ioSection.body.append(
    el('div', { fontSize: '11px', opacity: TOKENS.muted }, t('action.importHint')),
    exportArea,
    exportInfo,
    createButtonRow(copyButton, downloadButton),
    importArea,
    createButtonRow(importButton, pickButton, resetButton, fileInput),
  );
  // 展开时重算一次导出文本：收起期间改过的设置也能立刻反映出来。
  ioSection.root.addEventListener('toggle', () => {
    if (ioSection.root.open) refreshExport();
  });
  refreshExport();
  contentHost.append(ioSection.root);

  // ---------------------------------------------------------------- 诊断
  const diagnostics = createDiagnosticsView({ controller, t, variant: 'panel' });
  cleanups.push(() => diagnostics.dispose());
  const diagnosticsSection = createSection(t('group.diagnostics'));
  diagnosticsSection.body.append(diagnostics.root);
  contentHost.append(diagnosticsSection.root);

  // ---------------------------------------------------------------- 分栏导航
  //
  // 整页和面板标签页的内容都很长：一起听、遥控、同意、开关、歌词同步、三套编排、附加组件
  // （例如 Steam）自己的一栏、预设、导入导出、诊断。顶部给一条导航栏，点哪一栏下面就
  // **只显示那一栏**——一屏看完一类设置，不用一路往下滚。
  // 上次停留的栏记在模块级变量里，重开还停在原地；整页与面板标签页各记各的。
  const rememberCategory = (id) => {
    activeCategory = id;
    if (variant === 'tab') lastTabCategory = id;
    else lastPageCategory = id;
  };

  /** 卸载当前挂载的全部附加组件（组件列表变化、面板卸载时调用）。 */
  const unmountAddons = () => {
    addonCleanups.forEach((cleanup) => {
      try {
        cleanup();
      } catch (error) {
        console.warn('[jes] an addon cleanup failed', error);
      }
    });
    addonCleanups.clear();
  };

  /** 把一个附加组件挂进给定容器，并记下清理函数。 */
  const mountAddonInto = (def, host) => {
    let cleanup = null;
    try {
      cleanup = def.mount(host, { variant });
    } catch (error) {
      console.warn(`[jes] addon ${def.id} failed to mount`, error);
    }
    addonCleanups.set(def.id, () => {
      try {
        cleanup?.();
      } catch (error) {
        console.warn(`[jes] addon ${def.id} cleanup failed`, error);
      }
      host.remove();
    });
  };

  /** 平铺（设置面板）变体：组件按注册顺序依次挂在 addonContainer 里。 */
  const syncFlatAddons = () => {
    unmountAddons();
    addonContainer.replaceChildren();
    addonRegistry.list().forEach((def) => {
      const host = el('div', { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: '0' });
      addonContainer.append(host);
      mountAddonInto(def, host);
    });
  };

  let sectionNavInstance = null;
  let navRootEl = null;
  const pagedPanes = new Map();

  /** 整页 / 面板标签页：按当前组件列表重建分栏与内容（首次挂载与组件增删时调用）。 */
  const buildPaged = () => {
    try {
      sectionNavInstance?.dispose?.();
    } catch { /* noop */ }
    sectionNavInstance = null;
    navRootEl?.remove();
    navRootEl = null;
    pagedPanes.forEach((pane) => pane.remove());
    pagedPanes.clear();
    unmountAddons();
    // 没有遥控区（降级形态）就只留原来的平铺内容。
    if (!remoteSection) return;

    const addons = addonRegistry.list();
    const groups = [
      ...(togetherSection
        ? [{ id: 'together', label: t('category.together'), nodes: [togetherSection.root] }]
        : []),
      { id: 'remote', label: t('category.remote'), nodes: [remoteSection.root] },
      { id: 'lyricWs', label: t('category.lyricWs'), nodes: [lyricWsSection.root] },
      { id: 'options', label: t('category.options'), nodes: [consentSection.root, switchesSection.root, syncSection.root] },
      { id: 'layout', label: t('category.layout'), nodes: [smtcSection.root, pageTitleSection.root, phoneSection.root] },
      // 附加组件排在「编排」与「其他」之间（原来 Steam 分栏的位置）。
      ...addons.map((def) => ({
        id: `addon:${def.id}`,
        label: pickLabel(def.label, locale),
        nodes: [],
        addon: def,
      })),
      { id: 'more', label: t('category.more'), nodes: [presetSection.root, ioSection.root, diagnosticsSection.root] },
    ];

    // 上次停留的栏可能在这次版本里被移除了（比如旧的分类改名、附加组件被卸载）：退回默认栏
    // （整页「遥控」、面板标签页「一起听」），没有就用第一栏。
    const inTab = variant === 'tab';
    const defaultCategory = inTab ? 'together' : 'remote';
    const groupIds = groups.map((group) => group.id);
    const remembered = inTab ? lastTabCategory : lastPageCategory;
    const initialCategory = groupIds.includes(remembered)
      ? remembered
      : (groupIds.includes(defaultCategory) ? defaultCategory : groupIds[0]);

    // 每栏一个 pane：append 会把节点从 contentHost 里搬过来（同一节点只会存在于一处）。
    groups.forEach((group) => {
      const pane = el('div', { display: 'flex', flexDirection: 'column', gap: '12px' });
      group.nodes.forEach((node) => pane.append(node));
      if (group.addon) {
        // 组件自己画它的界面；容器归 JES 管，只负责给和收。
        const host = el('div', { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: '0' });
        pane.append(host);
        pagedPanes.set(group.id, pane);
        contentHost.append(pane);
        mountAddonInto(group.addon, host);
        return;
      }
      pagedPanes.set(group.id, pane);
      contentHost.append(pane);
    });

    const applyPane = (id) => {
      pagedPanes.forEach((pane, key) => {
        pane.style.display = key === id ? 'flex' : 'none';
      });
    };

    sectionNavInstance = createSectionNav({
      items: groups.map(({ id, label }) => ({ id, label })),
      initialId: initialCategory,
      compact: inTab,
      onSelect: (id) => {
        rememberCategory(id);
        applyPane(id);
        // 换栏回到顶部：上一栏滚到一半的位置不该带进下一栏。
        root.scrollTop = 0;
      },
    });
    navRootEl = sectionNavInstance.root;

    applyPane(sectionNavInstance.activeId);
    rememberCategory(sectionNavInstance.activeId);
    // 导航在内容上方：contentHost 已在 root 里就插在它前面，否则先追加导航。
    if (contentHost.parentNode === root) root.insertBefore(navRootEl, contentHost);
    else root.append(navRootEl);
  };

  if (paged) {
    // 即使没有遥控区（降级形态），内容也要挂上去，否则整页是空的。
    root.append(contentHost);
    buildPaged();
  } else {
    syncFlatAddons();
  }
  cleanups.push(unmountAddons);
  cleanups.push(() => {
    try {
      sectionNavInstance?.dispose?.();
    } catch { /* noop */ }
  });
  // 附加组件增删（配套模组启用/停用/重载）：重建挂载区，不留空壳留旧界面。
  cleanups.push(addonRegistry.subscribe(() => {
    if (root.isConnected) syncAddons();
  }));

  function syncAddons() {
    if (paged) buildPaged();
    else syncFlatAddons();
  }

  // ---------------------------------------------------------------- 重画
  /** 外部改动（预设、导入、重置、命令面板）：整块按新配置重画。 */
  function renderFromConfig(config) {
    renderedSignature = configSignature(config);
    switchSpecs.forEach((spec, index) => switches[index].setChecked(config.options[spec.key]));
    phoneSwitchSpecs.forEach((spec, index) => phoneSwitches[index].setChecked(config.options[spec.key]));
    // 同意可能在另一处挂载（设置区 / 播放器面板）里被改过：以 controller 为准，不各画各的。
    if (renderedConsent !== controller.getHostConsent()) renderConsent();
    else syncSwitchGates();
    syncOffsetRows(config);
    lists.forEach((list) => list.update(config.layout[list.target]));
    if (ioSection.root.open) exportArea.value = controller.getConfigText();
    diagnostics.repaint();
  }

  /** 高频通路（换行、跳转、播放状态）：只刷新文本，永远不重建。 */
  const refreshLive = () => {
    // 同意状态只有用户点按钮时才会变，但另一处挂载要先知道——它不经过配置签名。
    if (renderedConsent !== controller.getHostConsent()) renderConsent();
    const config = controller.getConfig();
    const signature = configSignature(config);
    if (signature !== renderedSignature) {
      // 正在输入自定义文本时不重建：重建会带走焦点和选区。
      if (!isFocusedInside(root)) {
        renderFromConfig(config);
        return;
      }
      renderedSignature = signature;
    }
    lists.forEach((list) => list.refreshPreview());
    if (ioSection.root.open && !isFocusedInside(exportArea)) {
      exportArea.value = controller.getConfigText();
    }
    diagnostics.repaint();
  };

  const unsubscribe = controller.subscribe(refreshLive);
  cleanups.push(unsubscribe);
  cleanups.push(() => root.remove());

  container.append(root);
  diagnostics.repaint();

  return () => {
    cleanups.splice(0).forEach((cleanup) => {
      try {
        cleanup();
      } catch { /* 卸载失败不该影响模组停用 */ }
    });
  };
};

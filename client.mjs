// mods/Just-Enough-Setting/client.mjs
// Just Enough Setting：把系统媒体（Windows SMTC / 媒体浮窗）的三行、标签页标题与手机端三行
// 交给可拖拽的片段列表编排。这些都在渲染进程里画 / 改；主进程入口（index.cjs）跑手机遥控服务
// 与「一起听」客户端，client 经 rpc 与它通信。Steam 的「正在玩」已在 1.10.0 拆到附属模组
// Just-Enough-Setting Steam（它注册的「Steam」栏会出现在本模组的设置界面里）。
//
// 这个入口只做装配：建 controller（运行时总装），然后把面板、播放页探针和命令注册进宿主的注册表，
// 其余实现都在 lib/ 与 ui/ 里。返回值是模组自己的清理函数，宿主停用 / 重载模组时会先调它，
// 再撤下本模组注册的所有条目。
//
// 想改行为的话先看这些位置：
//   lib/config.mjs      片段类型（含逐词歌词 / 播放时长）、编排目标、默认编排、预设、导入导出格式
//   lib/compose.mjs     片段列表 → 一行文本的拼接规则（进度条模板也在这里）
//   lib/clock.mjs       歌词行号与「精确排期到行时间戳 / 词时间戳」
//   lib/media-session.mjs 系统媒体接管层
//   ui/panel.mjs        设置面板；ui/fragment-list.mjs 单个目标栏的拖拽编辑器
//   lib/together-bridge.mjs 一起听（Listen Together）渲染桥；lib/together-match.mjs 跨平台歌曲匹配

// ------------------------------------------------------------- 模块版本戳
//
// 宿主导入入口用的是 `folia-mod://<id>/<client>?v=<内容摘要>`，规范里也写了「指纹变了就是新模块，
// 改完代码重载即生效」——但那只对**入口这一个文件**成立。
//
// 渲染进程的 ES 模块表是按**完整 URL** 缓存的，而相对导入解析出来的 URL 会把基准里的查询串丢掉：
// `./lib/config.mjs` 相对 `client.mjs?v=abc` 解析成 `lib/config.mjs`（没有 ?v=）。于是「改完文件 →
// 重新启用/重载模组」时，入口按新指纹重新求值，它 import 的同级文件却全部命中旧模块——面板上看不出
// 任何变化，只有重启整个应用才能生效（重启会换一个新的渲染进程，模块表随之清空）。
//
// 所以本模组每个文件的同级导入都带上自己 URL 里的查询串。这样一次加载里所有文件共享同一个指纹，
// 同一个模块从哪条路径进来都解析成同一个 URL（不会出现两份实例），而改过的模组整张模块图都是新的。
// `file://` 下 `search` 为空字符串，等价于普通相对导入。
const VERSION = new URL(import.meta.url).search;

const { PRESETS, SETTINGS_SCHEMA, HOME_TAB_ID, PANEL_TAB_ID } = await import(`./lib/config.mjs${VERSION}`);
const { createController } = await import(`./lib/controller.mjs${VERSION}`);
const { createTranslator, pickLabel } = await import(`./lib/i18n.mjs${VERSION}`);
const { createPanelMount } = await import(`./ui/panel.mjs${VERSION}`);
const { createDiagnosticsStageMount } = await import(`./ui/diagnostics.mjs${VERSION}`);
const { copyText } = await import(`./ui/dom.mjs${VERSION}`);
const { createRemoteBridge } = await import(`./lib/remote-bridge.mjs${VERSION}`);
const { createLyricWsBridge } = await import(`./lyric-ws/bridge.mjs${VERSION}`);
const { getTogetherBridge, disposeTogetherBridge } = await import(`./lib/together-bridge.mjs${VERSION}`);

/** 探针 / HUD 那个 stage 层的本地 id。 */
const STAGE_ID = 'diagnostics';

export default function activate(folium) {
  // 系统媒体与标签页标题只存在于主窗口。导出窗口里界面类注册表本来就是空实现、
  // 服务调用会抛错，所以在那里干脆什么都不注册。
  if (folium.env.context !== 'main') return undefined;

  const t = () => createTranslator(document.documentElement.lang || navigator.language);
  const toast = (message, type = 'info') => {
    try {
      folium.ui.toast(message, { type, durationMs: 2400 });
    } catch { /* 提示条失败不影响功能 */ }
  };

  let controller = null;
  let panelMount = null;
  let remoteBridge = null;
  let lyricWsBridge = null;
  let togetherBridge = null;
  // 手机端「主题跟随」：主题色的权威来源是宿主的全局 theme.changed 事件（Folium 契约），
  // 它不依赖 JES 面板是否开着——用户配对后关掉 JES 页面，CSS 变量那套就读不到了。
  // 事件缓存优先；没有事件（老宿主 / 还没换过主题）时回退到模组挂载容器的 --folium-* CSS 变量。
  let cachedTheme = null;
  // 挂载发生在 activate 返回之后，这里记下最近一次的容器给 getTheme 回退读取。
  let themeContainer = null;
  const withThemeProbe = (inner) => (container, ctx) => {
    themeContainer = container;
    return inner?.(container, ctx);
  };
  try {
    if (typeof folium.events?.on === 'function') {
      folium.events.on('theme.changed', (event) => {
        const theme = event?.theme;
        // FoliumTheme 的字段名是 accentColor / primaryColor / backgroundColor，值是 hex。
        if (!theme?.accentColor) return;
        cachedTheme = {
          accent: String(theme.accentColor),
          primary: String(theme.primaryColor || ''),
          bg: String(theme.backgroundColor || ''),
        };
        // 遥控服务开着就立即推一帧，不用等 1Hz ticker 的下一拍。
        if (remoteBridge?.running) remoteBridge.pushTheme();
      });
    }
  } catch {
    // 老宿主没有 theme.changed：保留 CSS 变量回退，主题跟随降级但不崩。
  }

  // 面板挂载点在注册之后才建得出来（要先拿到 settingsSections 的设置句柄），
  // 所以这里先给一层惰性转发：宿主挂载发生在 activate 返回之后，一定拿得到真身。
  const section = folium.registries.settingsSections.register({
    id: 'panel',
    label: { 'zh-CN': 'JES', en: 'JES' },
    description: {
      'zh-CN': '系统媒体三行与标签页标题的片段编排、歌词延迟、预设与导入导出。接管 Folia 自己的界面状态需要你在这里明确同意。',
      en: 'Fragment layout for the three system media rows and the tab title, lyric delay, presets, import/export. Taking over Folia’s own interface state needs your explicit consent here.',
    },
    settings: SETTINGS_SCHEMA,
    settingsPanel: (container, ctx) => withThemeProbe(panelMount)(container, ctx),
  });

  // `section.settings` 是宿主给的设置读写面（get / set / onChange）；Folium 1.5 把它叫 `params`。
  controller = createController({ folium, settings: section.settings, log: folium.log });
  panelMount = createPanelMount({ folium, controller, variant: 'section' });

  // 首页导航里的整页（v1.4）：同一份界面 + 顶部的手机遥控区，空间最宽裕。
  // 与 folia-mod-market 用同一个注册点（homeTabs）， folium.ui.openHomeTab(id) 打开。
  folium.registries.homeTabs.register({
    id: HOME_TAB_ID,
    label: { 'zh-CN': 'JES', en: 'JES' },
    order: 520,
    mount: withThemeProbe(createPanelMount({ folium, controller, variant: 'page' })),
  });

  // 播放页右侧面板里的标签页（v1.9.5）：和首页整页同一套分栏界面，收窄成一列，打开默认停在「一起听」。
  // 宿主把它排在面板标签行的末尾；正文是模组自己的容器（约 336px 宽，滚动由宿主的面板负责）。
  // 这是 v1.4 之前的挂法，注册表一直都在；没有它的宿主只记一条日志，首页整页照常可用。
  let panelTabRegistered = false;
  try {
    folium.registries.playerPanelTabs.register({
      id: PANEL_TAB_ID,
      label: { 'zh-CN': 'JES', en: 'JES' },
      icon: 'users',
      mount: withThemeProbe(createPanelMount({ folium, controller, variant: 'tab' })),
    });
    panelTabRegistered = true;
  } catch (error) {
    folium.log.warn('player panel tab is unavailable; JES stays reachable from the home page', error);
  }

  // 播放页上的诊断层。这个层始终注册，因为它是宿主歌词时钟的探针——
  // 只在播放页上，模组才能拿到与页面完全一致的歌词时钟和行号（见 lib/clock.mjs）；
  // HUD 开关只决定画不画那半透明的浮层。拿不到 stageLayers（清单没声明这个权限的旧宿主）时
  // 纯属少了个精度来源，功能照常。
  try {
    folium.registries.stageLayers.register({
      id: STAGE_ID,
      slot: 'player.stage.front',
      order: 900,
      interactive: false,
      mount: createDiagnosticsStageMount({
        controller,
        getTranslator: () => t(),
      }),
    });
  } catch (error) {
    folium.log.warn('diagnostics stage layer is unavailable; lyrics fall back to the playback-time estimate', error);
  }

  // ---------------------------------------------------------------- 命令
  // 功能性动作与设置都注册成命令，这样模组面板和命令面板里都能直接调用。
  const commands = folium.registries.commands;

  commands.register({
    id: 'open-panel',
    label: { 'zh-CN': '打开 JES', en: 'Open JES' },
    description: { 'zh-CN': '在首页整页里打开片段编排、诊断与手机遥控。', en: 'Open the fragment editor, diagnostics and phone remote on the home page.' },
    keywords: ['smtc', 'system media', 'media session', 'tab title', '系统媒体', '标签页标题', '媒体浮窗', '封面', '遥控', '手机', 'remote', 'phone'],
    run: () => {
      folium.ui.openHomeTab(HOME_TAB_ID);
      return { message: t()('message.panelOpened') };
    },
  });

  // 只有标签页真注册上了才给这条命令：openPlayerPanel 只切面板的标签，不会切到播放页，所以先导航。
  if (panelTabRegistered) {
    commands.register({
      id: 'open-player-tab',
      label: { 'zh-CN': '在播放页面板里打开 JES', en: 'Open JES in the player panel' },
      description: { 'zh-CN': '切到播放页，在右侧面板里打开 JES：一起听、手机遥控、系统媒体与片段编排等设置。', en: 'Switch to the player and open JES in the side panel: Listen Together, phone remote, system media and more.' },
      keywords: ['一起听', 'listen together', 'jes', 'player panel', 'side panel', '面板', '播放页', '遥控'],
      run: () => {
        folium.ui.navigate('player');
        folium.ui.openPlayerPanel(PANEL_TAB_ID);
        return { message: t()('message.playerTabOpened') };
      },
    });
  }

  commands.register({
    id: 'apply-preset',
    label: { 'zh-CN': '套用 SMTC 预设', en: 'Apply an SMTC preset' },
    description: { 'zh-CN': '一键套用整套编排与相关选项。', en: 'Apply a whole layout and the options that go with it.' },
    keywords: ['smtc', 'preset', '预设', '编排', '模板'],
    params: [{
      key: 'preset',
      type: 'select',
      label: { 'zh-CN': '预设', en: 'Preset' },
      options: PRESETS.map((preset) => ({ value: preset.id, label: preset.label })),
      defaultValue: PRESETS[0].id,
    }],
    run: ({ values }) => {
      const preset = PRESETS.find((item) => item.id === values.preset);
      if (!preset || !controller.applyPreset(preset.id)) {
        return { message: t()('message.importFailed') };
      }
      return { message: `${t()('message.presetApplied')} · ${pickLabel(preset.label, document.documentElement.lang)}` };
    },
  });

  commands.register({
    id: 'toggle',
    label: { 'zh-CN': '开关 SMTC 自定义', en: 'Toggle SMTC customization' },
    description: { 'zh-CN': '关闭后系统媒体恢复宿主原本的三行。', en: 'Off restores the host’s own three rows.' },
    keywords: ['smtc', 'toggle', '开关', '系统媒体'],
    run: () => {
      const next = !controller.getConfig().options.enabled;
      controller.setOption('enabled', next);
      return { message: next ? t()('status.enabled') : t()('status.disabled') };
    },
  });

  commands.register({
    id: 'sync-mode',
    label: { 'zh-CN': 'SMTC 歌词延迟模式', en: 'SMTC lyric delay mode' },
    description: { 'zh-CN': '自动精确排期到行时间戳，或改为手动延迟。', en: 'Schedule to the line timestamps, or switch to a manual delay.' },
    keywords: ['smtc', 'lyric delay', 'sync', '歌词延迟', '同步'],
    params: [{
      key: 'mode',
      type: 'select',
      label: { 'zh-CN': '模式', en: 'Mode' },
      options: [
        { value: 'auto', label: { 'zh-CN': '自动（精确排期到行时间戳）', en: 'Auto (line timestamps)' } },
        { value: 'manual', label: { 'zh-CN': '手动（±3 秒）', en: 'Manual (±3 s)' } },
      ],
      defaultValue: 'auto',
    }],
    run: ({ values }) => {
      controller.setOption('lyricSyncMode', values.mode);
      return { message: controller.describeStatus() };
    },
  });

  commands.register({
    id: 'manual-offset',
    label: { 'zh-CN': '设置 SMTC 歌词手动延迟', en: 'Set the SMTC manual lyric delay' },
    description: { 'zh-CN': '正值推迟、负值提前，单位秒；会同时切到手动模式。', en: 'Positive delays, negative advances, in seconds; also switches to manual mode.' },
    keywords: ['smtc', 'offset', 'delay', '歌词延迟', '偏移'],
    params: [{
      key: 'seconds',
      type: 'number',
      label: { 'zh-CN': '延迟（秒）', en: 'Delay (s)' },
      min: -3,
      max: 3,
      step: 0.05,
      defaultValue: 0,
    }],
    run: ({ values }) => {
      const seconds = Number(values.seconds) || 0;
      controller.setOption('manualOffsetSeconds', seconds);
      controller.setOption('lyricSyncMode', 'manual');
      return { message: `${t()('option.manualOffset')} ${seconds >= 0 ? '+' : ''}${seconds.toFixed(2)} s` };
    },
  });

  commands.register({
    id: 'copy-config',
    label: { 'zh-CN': '复制 SMTC 配置 JSON', en: 'Copy the SMTC config JSON' },
    description: { 'zh-CN': '把当前编排与选项复制到剪贴板。', en: 'Copy the current layout and options to the clipboard.' },
    keywords: ['smtc', 'export', 'json', '导出', '复制', '配置'],
    run: async () => {
      const text = controller.getConfigText();
      const copied = await copyText(text);
      return { message: copied ? t()('message.copied') : t()('message.copyFailed') };
    },
  });

  commands.register({
    id: 'reset',
    label: { 'zh-CN': '重置 SMTC 配置', en: 'Reset the SMTC config' },
    description: { 'zh-CN': '编排与选项都回到默认值。', en: 'Restore the default layout and options.' },
    keywords: ['smtc', 'reset', 'default', '重置', '恢复默认'],
    run: () => {
      controller.resetConfig();
      return { message: t()('message.reset') };
    },
  });

  commands.register({
    id: 'diagnostics',
    label: { 'zh-CN': '查看 SMTC 诊断摘要', en: 'Show the SMTC diagnostics summary' },
    description: { 'zh-CN': '歌曲、歌曲 ID、歌词行数、播放进度与当前歌词。', en: 'Song, song id, lyric line count, progress and the current lyric.' },
    keywords: ['smtc', 'diagnostics', 'debug', '诊断', '排查', '歌词不显示'],
    run: () => ({ message: controller.describeStatus() }),
  });

  commands.register({
    id: 'toggle-lyric-ws',
    label: { 'zh-CN': '开关歌词 WebSocket', en: 'Toggle lyric WebSocket' },
    description: { 'zh-CN': '打开或关闭只监听本机的歌词 WebSocket 服务。', en: 'Turn the local-only lyric WebSocket server on or off.' },
    keywords: ['lyric', 'websocket', 'ws', '歌词', '歌词接口', 'obs', 'overlay', '预览'],
    run: async () => {
      try {
        const status = await folium.rpc.call('lyricWs.status');
        const next = !status?.enabled;
        const result = await folium.rpc.call('lyricWs.setEnabled', next);
        if (result?.ok) {
          const url = result.status?.running ? result.status.url : '';
          return { message: `${t()(next ? 'message.lyricWsEnabled' : 'message.lyricWsDisabled')}${url ? ` · ${url}` : ''}` };
        }
        return { message: `${t()('message.lyricWsFailed')}: ${result?.error || ''}` };
      } catch (error) {
        return { message: `${t()('message.lyricWsFailed')}: ${error?.message || error}` };
      }
    },
  });

  commands.register({
    id: 'set-lyric-ws-port',
    label: { 'zh-CN': '设置歌词 WebSocket 端口', en: 'Set lyric WebSocket port' },
    description: { 'zh-CN': '改用新的本机监听端口；服务开着时会按新端口重启。', en: 'Use a new local listening port; restarts the server when it is on.' },
    keywords: ['lyric', 'websocket', 'ws', 'port', '歌词', '端口'],
    params: [{
      key: 'port',
      type: 'number',
      label: { 'zh-CN': '端口', en: 'Port' },
      min: 0,
      max: 65535,
      step: 1,
      defaultValue: 8765,
    }],
    run: async ({ values }) => {
      const port = Number(values.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        return { message: t()('lyricWs.portInvalid') };
      }
      try {
        const result = await folium.rpc.call('lyricWs.setPort', port);
        if (result?.ok) {
          const shown = result.status?.running ? result.status.actualPort : result.port;
          return { message: t()('message.lyricWsPortSet', { port: shown }) };
        }
        return { message: `${t()('lyricWs.portFailed')}: ${result?.error || ''}` };
      } catch (error) {
        return { message: `${t()('lyricWs.portFailed')}: ${error?.message || error}` };
      }
    },
  });

  // 手机遥控桥：main 侧服务器启动后经 rpc.send('remote.active') 通知，
  // 这里才真正开始采集播放状态；关掉服务器或模组停用时停止。
  // 老宿主没有 rpc.on 时 bridge 收不到通知，也不会打扰用户——只是遥控不可用。
  // 传 settings：手机端的「SMTC 设置」页要能读当前配置、也能把改动写回来。
  // 传 getContext：手机端的三行要用同一套片段引擎渲染（歌词 / 进度条片段都需要当前歌词与进度）。
  remoteBridge = createRemoteBridge({
    folium,
    settings: section.settings,
    getContext: () => controller.getContext(),
    // 手机端主题跟随：优先用 theme.changed 事件的缓存（不依赖 JES 面板开着），
    // 没有事件时再回退到模组挂载容器的 --folium-* CSS 变量。
    getTheme: () => {
      if (cachedTheme) return cachedTheme;
      const probe = themeContainer?.isConnected
        ? themeContainer
        : document.querySelector('[data-folium-owner="just-enough-setting"]');
      if (!probe) return null;
      try {
        const style = getComputedStyle(probe);
        const read = (name) => style.getPropertyValue(name).trim();
        const theme = {
          accent: read('--folium-accent'),
          primary: read('--folium-primary'),
          bg: read('--folium-bg'),
        };
        return theme.accent ? theme : null;
      } catch {
        return null;
      }
    },
    log: folium.log,
  });
  let activeOff = null;
  try {
    if (typeof folium.rpc?.on === 'function') {
      activeOff = folium.rpc.on('remote.active', (payload) => {
        if (payload?.active) remoteBridge.start();
        else remoteBridge.stop();
      });
    }
  } catch (error) {
    folium.log.warn('remote.active listener unavailable', error);
  }

  // 遥控开关现在是持久化的：Folia 启动时主进程可能已经按上次的配置把服务起好了，而那条
  // remote.active 通知往往比这里的监听还早（渲染进程刚起来），收不到就永远不会开始采集。
  // 所以这里主动问一次当前状态——真正在跑就把采集挂上。
  void (async () => {
    try {
      const status = await folium.rpc.call('remote.status');
      if (status && status.running && !remoteBridge.running) remoteBridge.start();
    } catch {
      // 老宿主没有这个 rpc：那就只靠 remote.active 通知，行为和以前一样。
    }
  })();

  // 歌词 WebSocket 桥：服务运行时把当前歌词按逐行 / 逐词推给主进程广播；关掉即停止采集。
  lyricWsBridge = createLyricWsBridge({ folium, controller, log: folium.log });
  let lyricWsActiveOff = null;
  try {
    if (typeof folium.rpc?.on === 'function') {
      lyricWsActiveOff = folium.rpc.on('lyricWs.active', (payload) => {
        if (payload?.active) lyricWsBridge.start();
        else lyricWsBridge.stop();
      });
    }
  } catch (error) {
    folium.log.warn('[lyric-ws] active listener unavailable', error);
  }
  void (async () => {
    try {
      const status = await folium.rpc.call('lyricWs.status');
      if (status && status.running && !lyricWsBridge.running) lyricWsBridge.start();
    } catch {
      // 老宿主没有这个 rpc：和遥控一样只靠 lyricWs.active 通知。
    }
  })();

  // 一起听渲染桥：与面板共用同一个模块级单例；监听 together.event、读播放状态并做同步。
  // 老宿主没有 rpc.on / omni 时桥内部自己降级，这里只保证创建失败不拖垮整个模组。
  try {
    togetherBridge = getTogetherBridge({ folium, log: folium.log });
    togetherBridge?.start?.();
  } catch (error) {
    folium.log.warn('[together] could not start the together bridge', error);
  }

  controller.start();

  return () => {
    try { activeOff?.(); } catch { /* noop */ }
    try { lyricWsActiveOff?.(); } catch { /* noop */ }
    try { disposeTogetherBridge(); } catch { /* noop */ }
    lyricWsBridge?.dispose();
    remoteBridge?.dispose();
    controller.dispose();
  };
}

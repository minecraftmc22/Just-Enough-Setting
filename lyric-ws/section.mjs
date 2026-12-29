// mods/Just-Enough-Setting/lyric-ws/section.mjs
// 设置面板里的「歌词 WebSocket」区块：开关、端口、监听地址、实时预览与协议说明。
//
// 服务开关 / 端口 / 状态经 folium.rpc.call 走 main 侧的 lyricWs.* handlers；
// 预览直接读 controller 的当前快照，并复用 protocol.mjs，与真正发到 WS 的结构保持一致。

const VERSION = new URL(import.meta.url).search;

const {
  TOKENS, copyText, createButton, createDisclosure, createSection, createSwitch, createTextInput, el, setText,
} = await import(`../ui/dom.mjs${VERSION}`);
const { buildLyricPayload } = await import(`./protocol.mjs${VERSION}`);

const STATUS_POLL_MS = 1500;
const DEFAULT_PORT = 8765;

const createDefaultStatus = () => ({
  available: true,
  reason: '',
  enabled: false,
  running: false,
  port: DEFAULT_PORT,
  actualPort: 0,
  host: '127.0.0.1',
  url: '',
  token: '',
  connectUrl: '',
  clients: { total: 0, line: 0, word: 0 },
});

const normalizeStatus = (value, previous) => ({
  available: value.available !== false,
  reason: String(value.reason ?? ''),
  enabled: Boolean(value.enabled),
  running: Boolean(value.running),
  port: Number.isInteger(value.port) ? value.port : previous.port,
  actualPort: Number(value.actualPort) || 0,
  host: String(value.host || '127.0.0.1'),
  url: String(value.url || ''),
  token: String(value.token || ''),
  connectUrl: String(value.connectUrl || ''),
  clients: {
    total: Number(value.clients?.total) || 0,
    line: Number(value.clients?.line) || 0,
    word: Number(value.clients?.word) || 0,
  },
});

export const createLyricWsSection = ({ folium, controller, t, toast }) => {
  const rpc = async (name, ...args) => {
    try {
      return await folium.rpc.call(name, ...args);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  };

  const section = createSection(t('lyricWs.title'), t('lyricWs.subtitle'));
  const root = section.root;
  const body = section.body;
  const cleanups = [];
  let status = createDefaultStatus();
  let disposed = false;
  /** 预览的词精度消费者身份：服务关着时也能在词边界刷新逐词预览，卸载时释放。 */
  const previewConsumer = {};
  try {
    controller.setWordPrecisionConsumer?.(previewConsumer, true);
  } catch (error) {
    console.warn('[jes] lyric preview could not enable word precision', error);
  }
  cleanups.push(() => {
    try {
      controller.setWordPrecisionConsumer?.(previewConsumer, false);
    } catch { /* noop */ }
  });

  const mergeStatus = (value) => {
    if (!value || typeof value !== 'object') return;
    if (!('running' in value) && !('available' in value)) return;
    status = normalizeStatus(value, status);
    renderStatus();
  };

  // ---- 开关 ----
  const enableSwitch = createSwitch({
    label: t('lyricWs.enable'),
    description: t('lyricWs.enableHint'),
    checked: false,
    onChange: async (value) => {
      const result = await rpc('lyricWs.setEnabled', value);
      if (result?.status) mergeStatus(result.status);
      if (result?.ok) {
        toast(t(value ? 'lyricWs.started' : 'lyricWs.stopped'), 'success');
      } else {
        toast(`${t('lyricWs.startFailed')}: ${result?.error || ''}`, 'error');
      }
      await refresh();
    },
  });

  // ---- 状态与监听地址 ----
  const stateText = el('span', { fontWeight: '600' }, '—');
  const stateRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' },
    el('span', { opacity: TOKENS.muted }, t('lyricWs.state')), stateText);
  const clientsText = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');

  const addressText = el('code', {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '12px',
    wordBreak: 'break-all',
  }, '—');
  const copyButton = createButton({
    label: t('lyricWs.copyAddress'),
    onClick: async () => {
      const url = status.running ? (status.connectUrl || status.url || '') : '';
      if (!url) {
        toast(t('lyricWs.notRunning'), 'error');
        return;
      }
      const copied = await copyText(url, copyButton);
      toast(copied ? t('message.copied') : t('message.copyFailed'), copied ? 'success' : 'error');
    },
  });
  const addressRow = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' },
    el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, t('lyricWs.addressHint')),
    el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }, addressText, copyButton));

  // ---- 端口设置 ----
  // 与手机遥控同一套焦点 / 脏值保护：轮询不能把正在输入的端口改回旧值。
  let portDirty = false;
  const portFocused = () => {
    const node = portInput.input;
    const scope = node.getRootNode?.();
    const active = scope && 'activeElement' in scope ? scope.activeElement : null;
    return (active ?? document.activeElement) === node;
  };
  const portInput = createTextInput({
    label: t('lyricWs.port'),
    description: t('lyricWs.portHint'),
    value: String(DEFAULT_PORT),
    placeholder: String(DEFAULT_PORT),
    type: 'number',
    onChange: () => { portDirty = true; },
    onEnter: () => { void applyPort(); },
  });
  const setPortButton = createButton({
    label: t('lyricWs.applyPort'),
    onClick: () => { void applyPort(); },
  });
  // 同类修正：点击按钮不能让输入框先失焦把刚输入的端口回滚成旧状态，否则 click 会提交旧值。
  setPortButton.addEventListener('mousedown', (event) => event.preventDefault());
  portInput.input.addEventListener('blur', (event) => {
    if (event?.relatedTarget === setPortButton) return;
    portDirty = false;
    void refresh();
  });
  const portRow = el('div', { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'flex-end' },
    portInput.root, setPortButton);

  async function applyPort() {
    const raw = String(portInput.value ?? '').trim();
    const value = raw === '' ? NaN : Number(raw);
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      toast(t('lyricWs.portInvalid'), 'error');
      return;
    }
    setPortButton.disabled = true;
    const result = await rpc('lyricWs.setPort', value);
    setPortButton.disabled = false;
    if (result?.status) {
      portDirty = false;
      mergeStatus(result.status);
    }
    if (result?.ok) {
      const shown = result.status?.running ? result.status.actualPort : (result.port ?? value);
      toast(t('lyricWs.portApplied', { port: shown }), 'success');
      await refresh();
      return;
    }
    toast(`${t('lyricWs.portFailed')}: ${result?.error || ''}`, 'error');
  }

  // ---- 实时预览 ----
  const previewTitle = el('div', { fontSize: '12px', fontWeight: '600', marginTop: '4px' }, t('lyricWs.previewTitle'));
  const previewHint = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, t('lyricWs.previewHint'));
  const songText = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, t('lyricWs.noSong'));
  const linePreview = el('div', { fontSize: '13px', fontWeight: '600', lineHeight: '1.5', wordBreak: 'break-word' }, '—');
  const translationPreview = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');
  const wordPreview = el('div', {
    display: 'flex', flexWrap: 'wrap', gap: '4px', minHeight: '22px', alignItems: 'center',
    whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  }, '—');
  const wordMeta = el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, '');

  const previewBox = (label, ...children) => el('div', {
    border: TOKENS.border,
    borderRadius: '8px',
    padding: '8px 10px',
    background: TOKENS.soft,
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: '0',
  },
  el('div', { fontSize: '10px', fontWeight: '600', letterSpacing: '0.04em', opacity: TOKENS.muted }, label),
  ...children);

  const lineBox = previewBox(t('lyricWs.lineLabel'), linePreview, translationPreview);
  const wordBox = previewBox(t('lyricWs.wordLabel'), wordPreview, wordMeta);
  const previewGrid = el('div', {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
    gap: '8px',
  }, lineBox, wordBox);

  const renderPreview = () => {
    let linePayload = null;
    let wordPayload = null;
    try {
      const snapshot = controller.getSnapshot();
      linePayload = buildLyricPayload(snapshot, 'line');
      wordPayload = buildLyricPayload(snapshot, 'word');
    } catch (error) {
      console.warn('[jes] lyric preview failed', error);
      return;
    }
    const song = wordPayload.song;
    setText(songText, song
      ? `${song.title}${song.artist ? ` — ${song.artist}` : ''}${song.album ? ` · ${song.album}` : ''}`
      : t('lyricWs.noSong'));

    const line = linePayload.line;
    setText(linePreview, line?.text || '—');
    linePreview.style.opacity = line?.text ? '1' : TOKENS.muted;
    setText(translationPreview, line?.translation || '');
    translationPreview.style.display = line?.translation ? 'block' : 'none';

    const words = Array.isArray(wordPayload.words) ? wordPayload.words : [];
    wordPreview.replaceChildren();
    if (words.length === 0) {
      wordPreview.append(el('span', { opacity: line?.text ? '0.8' : TOKENS.muted }, line?.text || '—'));
      setText(wordMeta, line?.text ? t('lyricWs.noWordTiming') : '');
      return;
    }
    const currentIndex = wordPayload.word && Number.isInteger(wordPayload.word.index)
      ? wordPayload.word.index
      : -1;
    words.forEach((word) => {
      const isCurrent = word.index === currentIndex;
      wordPreview.append(el('span', {
        padding: '1px 4px',
        borderRadius: '4px',
        opacity: word.revealed ? '1' : '0.38',
        color: isCurrent ? TOKENS.accent : 'inherit',
        fontWeight: isCurrent ? '600' : '400',
        background: isCurrent ? TOKENS.soft : 'transparent',
      }, word.text));
    });
    setText(wordMeta, wordPayload.word
      ? t('lyricWs.wordProgress', {
        word: wordPayload.word.text.trim(),
        current: wordPayload.word.index + 1,
        total: wordPayload.wordCount,
      })
      : t('lyricWs.wordNotStarted'));
  };

  // ---- 协议说明 ----
  const protocol = createDisclosure(t('lyricWs.protocolTitle'));
  const codeStyle = {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '11px',
    lineHeight: '1.5',
    padding: '5px 8px',
    margin: '0',
    borderRadius: '6px',
    border: TOKENS.border,
    background: TOKENS.soft,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-all',
  };
  const sample = (text) => el('pre', codeStyle, text);
  protocol.body.append(
    el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, t('lyricWs.protocolHint')),
    sample('{"type":"subscribe","mode":"line"}'),
    sample('{"type":"subscribe","mode":"word"}'),
    sample('{"type":"get","mode":"word"}'),
    sample('{"type":"unsubscribe"}'),
    el('div', { fontSize: '11px', opacity: TOKENS.muted, lineHeight: '1.45' }, t('lyricWs.protocolNote')),
  );

  function renderStatus() {
    const running = Boolean(status.running);
    let label = t('lyricWs.state.off');
    let color = TOKENS.muted;
    if (status.available === false) {
      label = t('lyricWs.state.unavailable');
      color = '#e5484d';
    } else if (running) {
      label = t('lyricWs.state.running');
      color = '#30a46c';
    } else if (status.enabled && status.reason) {
      label = `${t('lyricWs.state.error')}: ${status.reason}`;
      color = '#e5484d';
    }
    setText(stateText, label);
    stateText.style.color = color;
    enableSwitch.setChecked(Boolean(status.enabled));

    const url = running ? (status.connectUrl || status.url || '') : '';
    setText(addressText, url || '—');
    copyButton.disabled = !url;
    copyButton.style.opacity = url ? '1' : '0.45';
    setText(clientsText, running
      ? t('lyricWs.clients', {
        total: status.clients.total,
        line: status.clients.line,
        word: status.clients.word,
      })
      : '');
    if (Number.isInteger(status.port) && !portDirty && !portFocused()) {
      portInput.setValue(String(status.port));
    }
  }

  async function refresh() {
    if (disposed) return;
    const next = await rpc('lyricWs.status');
    if (disposed) return;
    mergeStatus(next);
  }

  body.append(
    enableSwitch.root,
    stateRow,
    clientsText,
    addressRow,
    portRow,
    previewTitle,
    previewHint,
    songText,
    previewGrid,
    protocol.root,
  );

  renderStatus();
  renderPreview();
  const unsubscribe = controller.subscribe(() => renderPreview());
  cleanups.push(unsubscribe);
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

export default createLyricWsSection;

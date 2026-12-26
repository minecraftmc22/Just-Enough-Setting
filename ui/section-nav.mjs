// mods/Just-Enough-Setting/ui/section-nav.mjs
// 整页顶部的分栏导航：点哪一栏，下面就只显示那一栏的内容。
//
// 和 category-bar.mjs 的区别：那个是「滚动定位 + 高亮」，内容始终全在页面上；
// 这里是真正换页——整页塞了遥控、同意、开关、歌词同步、三套编排、Steam、预设、
// 导入导出、诊断，一屏一屏滚下来找设置太累，分栏之后一屏只看一类。
//
// 两个实现上的注意点：
//   - 整页挂在宿主的 Shadow DOM 里，滚动容器是面板自己那个 overflow:auto 的 div，
//     所以导航条用 position:sticky（它自己也是滚动容器的子元素）；
//   - 只在「用户点击」时回调 onSelect，程序化 setActive 不回调，免得调用方自己触发自己。

const VERSION = new URL(import.meta.url).search;
const { TOKENS, el } = await import(`./dom.mjs${VERSION}`);

const CHIP_BASE = {
  fontFamily: TOKENS.font,
  fontSize: '11px',
  lineHeight: '1.4',
  padding: '5px 12px',
  borderRadius: '999px',
  border: TOKENS.border,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

/** 紧凑版（播放页右侧面板的标签页，只有约 300px 可用）：栏目多一点也能排在一行。 */
const CHIP_COMPACT = {
  padding: '4px 10px',
};

/**
 * @param {object} options
 * @param {Array<{id:string, label:string}>} options.items 分栏（第一项是默认栏）
 * @param {string|null} [options.initialId] 上次停留的栏；不在 items 里就退回第一栏
 * @param {(id:string)=>void} [options.onSelect] 用户点了某一栏
 * @param {boolean} [options.compact] 栏目之间更紧：容器很窄时用
 */
export const createSectionNav = ({ items, initialId = null, onSelect = null, compact = false }) => {
  const groups = (Array.isArray(items) ? items : []).filter((item) => item && item.id);
  if (!groups.length) {
    return { root: el('div'), activeId: null, setActive: () => {}, dispose: () => {} };
  }

  const root = el('div', {
    position: 'sticky',
    top: '0',
    zIndex: '3',
    display: 'flex',
    flexWrap: 'wrap',
    gap: compact ? '4px' : '6px',
    alignItems: 'center',
    padding: '6px 0 8px',
    margin: '0 0 2px',
    // 吸顶时会盖住下面滚过去的内容：半透明毛玻璃，明暗两套主题都看得清。
    background: 'rgba(127, 127, 127, 0.12)',
    backdropFilter: 'blur(10px)',
    borderRadius: '10px',
  });
  root.setAttribute('role', 'tablist');

  let active = groups.some((item) => item.id === initialId) ? initialId : groups[0].id;
  const chips = new Map();

  const paint = () => {
    chips.forEach((chip, id) => {
      const on = id === active;
      chip.style.borderColor = on ? TOKENS.accent : 'rgba(127, 127, 127, 0.26)';
      chip.style.background = on ? 'rgba(127, 127, 127, 0.18)' : 'transparent';
      chip.style.fontWeight = on ? '600' : '400';
      chip.style.opacity = on ? '1' : '0.75';
      chip.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  };

  const setActive = (id) => {
    if (!chips.has(id) || id === active) return;
    active = id;
    paint();
  };

  groups.forEach((item) => {
    const chip = el('button', { ...CHIP_BASE, ...(compact ? CHIP_COMPACT : null) }, item.label);
    chip.type = 'button';
    chip.title = item.label;
    chip.setAttribute('role', 'tab');
    chip.addEventListener('click', () => {
      if (item.id === active) return;
      setActive(item.id);
      onSelect?.(item.id);
    });
    chips.set(item.id, chip);
    root.append(chip);
  });
  paint();

  return {
    root,
    get activeId() {
      return active;
    },
    setActive,
    dispose() {
      root.remove();
    },
  };
};

export default createSectionNav;

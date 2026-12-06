// mods/Just-Enough-Setting/ui/category-bar.mjs
// 整页顶部的分类栏：把一长串区块分成几组，点一下滚过去，滚动时高亮当前那一组。
//
// 为什么是「滚动定位」而不是「点一下只显示那一组」：
// 这是设置页，隐藏起来的开关会让人以为设置丢了（「我的歌词延迟跑哪去了？」），
// 而分组只是为了少滚几屏。所以这里只做导航：内容一直在，位置一眼能找到。
//
// 两个实现上的坑：
//   - 整页挂在宿主的 Shadow DOM 里，滚动容器是面板自己那个 overflow:auto 的 div，
//     所以要拿它的 getBoundingClientRect 当基准，不能用 window.scrollY；
//   - 吸顶条自己也是这个滚动容器的子元素，position:sticky 才会跟着内容走。

const VERSION = new URL(import.meta.url).search;
const { TOKENS, el } = await import(`./dom.mjs${VERSION}`);

const CHIP_BASE = {
  fontFamily: TOKENS.font,
  fontSize: '11px',
  lineHeight: '1.4',
  padding: '4px 10px',
  borderRadius: '999px',
  border: TOKENS.border,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

/** 判定「滚到这一组了」的阈值：吸顶条高度 + 一点余量。 */
const SPY_OFFSET = 54;

/**
 * @param {object} options
 * @param {HTMLElement} options.scroller 滚动容器（整页那个 overflow:auto 的 div）
 * @param {Array<{id:string, label:string, targets:HTMLElement[]}>} options.items 分组；targets 的第一个元素是落点
 * @param {(id:string)=>void} [options.onSelect] 用户点了某一组（可选，用来记偏好）
 */
export const createCategoryNav = ({ scroller, items, onSelect = null }) => {
  const groups = (Array.isArray(items) ? items : []).filter((item) => item && item.targets && item.targets.length);
  if (!groups.length) return { root: el('div'), setActive: () => {}, dispose: () => {} };

  const root = el('div', {
    position: 'sticky',
    top: '0',
    zIndex: '3',
    display: 'flex',
    flexWrap: 'wrap',
    gap: '6px',
    alignItems: 'center',
    padding: '6px 0 8px',
    margin: '0 0 2px',
    // 吸顶时会盖住下面滚过去的内容：给一层毛玻璃背景，明暗两套主题下都不至于糊成一片。
    background: 'rgba(127, 127, 127, 0.12)',
    backdropFilter: 'blur(10px)',
    borderRadius: '10px',
  });

  let active = groups[0].id;
  const chips = new Map();

  const paint = () => {
    chips.forEach((chip, id) => {
      const on = id === active;
      chip.style.borderColor = on ? TOKENS.accent : 'rgba(127, 127, 127, 0.26)';
      chip.style.background = on ? 'rgba(127, 127, 127, 0.18)' : 'transparent';
      chip.style.fontWeight = on ? '600' : '400';
      chip.style.opacity = on ? '1' : '0.75';
    });
  };

  const setActive = (id) => {
    if (!chips.has(id) || id === active) return;
    active = id;
    paint();
  };

  groups.forEach((item) => {
    const chip = el('button', { ...CHIP_BASE }, item.label);
    chip.type = 'button';
    chip.title = item.label;
    chip.addEventListener('click', () => {
      setActive(item.id);
      try {
        // block:'start' 会让目标贴到滚动容器顶部；吸顶条盖住一点也算正常导航行为。
        item.targets[0].scrollIntoView({ block: 'start', behavior: 'smooth' });
      } catch {
        item.targets[0].scrollIntoView?.();
      }
      onSelect?.(item.id);
    });
    chips.set(item.id, chip);
    root.append(chip);
  });
  paint();

  // 滚动高亮：取「已经越过阈值的那一组里面的最后一组」。
  // 只在高亮真的变了时才改样式，滚动过程中的回调于是接近零成本。
  let frame = 0;
  const measure = () => {
    frame = 0;
    const base = scroller.getBoundingClientRect().top;
    let current = groups[0].id;
    groups.forEach((item) => {
      const node = item.targets[0];
      if (!node || !node.isConnected) return;
      const top = node.getBoundingClientRect().top - base;
      if (top <= SPY_OFFSET) current = item.id;
    });
    setActive(current);
  };
  const onScroll = () => {
    if (frame) return;
    frame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(measure)
      : setTimeout(measure, 16);
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });

  return {
    root,
    setActive,
    /** 布局变了（比如切换了预设导致高度变化）后重算一次高亮。 */
    refresh: measure,
    dispose() {
      scroller.removeEventListener('scroll', onScroll);
      if (frame) {
        try {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
          else clearTimeout(frame);
        } catch { /* noop */ }
        frame = 0;
      }
      root.remove();
    },
  };
};

export default createCategoryNav;

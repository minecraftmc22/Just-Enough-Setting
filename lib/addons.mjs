// mods/Just-Enough-Setting/lib/addons.mjs（与 Just-Enough-Setting-Steam/lib/addons.mjs 是同一份）
// 通用「附加组件」注册表：JES 的设置界面给配套模组留的一栏扩展点。
//
// Folium 没有模组间通信 / 注入接口，但同一窗口里的模组脚本共享 globalThis。JES 和配套模组
// 约定在这上面放一个注册表对象（Symbol.for('jes.addons.v1')），两边都惰性取、谁先加载都可以：
//
//   - 配套模组：registry.register({ id, label, order?, mount(container, ctx) → cleanup? })
//     mount 被调用时把界面画进 JES 给的容器里，返回值是清理函数（JES 在卸载/重建时调用）。
//     ctx.variant 是 JES 当前挂载形态：'page'（首页整页）| 'tab'（播放页面板标签页）| 'section'（设置区块）。
//   - JES：建面板时 registry.list() 列出所有组件，为每个组件多出一栏（分栏）或一块（平铺）；
//     registry.subscribe(fn) 在组件增删时通知，用来重建。
//
// 这里不碰宿主私有接口、不改宿主 DOM；组件只画 JES 交到它手里的容器。

const KEY = Symbol.for('jes.addons.v1');

/**
 * 取（或惰性创建）附加组件注册表。返回值：
 *   { version, addons: Map<id, def>, register(def) → { dispose() }, subscribe(fn) → off, list() → def[] }
 */
export const getAddonRegistry = () => {
  const existing = globalThis[KEY];
  if (existing && existing.version === 1 && existing.addons instanceof Map && typeof existing.register === 'function') {
    return existing;
  }

  const addons = new Map();
  const listeners = new Set();
  const emit = () => {
    [...listeners].forEach((listener) => {
      try {
        listener();
      } catch {
        // 某个订阅方（面板）自己出错，不拖垮其它订阅方，也不让注册方失败。
      }
    });
  };

  const registry = {
    version: 1,
    addons,
    /**
     * 注册（或替换同 id 的）组件。返回的 dispose 只删除自己注册的那一项：
     * 同一 id 被后来者覆盖后，旧句柄的 dispose 不会把新组件删掉。
     */
    register(def) {
      if (!def || typeof def !== 'object') throw new Error('addon definition must be an object');
      const id = typeof def.id === 'string' ? def.id.trim() : '';
      if (!id) throw new Error('addon id must be a non-empty string');
      if (typeof def.mount !== 'function') throw new Error(`addon ${id}: mount must be a function`);
      const label = def.label && typeof def.label === 'object'
        ? { ...def.label }
        : { en: String(def.label ?? id) };
      const order = Number.isFinite(def.order) ? def.order : 500;
      const entry = { id, label, order, mount: def.mount };
      addons.set(id, entry);
      emit();
      let disposed = false;
      const handle = {
        dispose() {
          if (disposed) return;
          disposed = true;
          if (addons.get(id) === entry) {
            addons.delete(id);
            emit();
          }
        },
      };
      return handle;
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 当前已注册的组件，按 order 升序、同值按 id。 */
    list() {
      return [...addons.values()].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    },
  };

  globalThis[KEY] = registry;
  return registry;
};

export const ADDON_REGISTRY_SYMBOL = KEY;

// mods/Just-Enough-Setting/ui/together-style.mjs
// 「一起听」整页的样式表：注入到区块根的 <style> 里，全部规则限定在 .jes-tg 下。
//
// 颜色跟随宿主主题（继承文字色 + --folium-accent），卡片 / 边框 / 输入底用半透明灰，
// 明暗两套主题都可用。布局用网格和卡片，窄屏自动收成单列。
//
// 窄布局的同一套规则有两个出口：整页在窄窗口下由视口媒体查询触发；挂在播放页右侧面板标签页里时
// 容器只有约 336px 宽、视口却很宽，媒体查询不会触发，所以根节点带 .is-compact 时再出一份。
// 规则只写一遍，用下面的函数套上不同的选择器前缀。

/** 窄布局第一档（视口 ≤900px / 紧凑版）：整块并排的两栏收成单列。 */
const narrowRules = (scope) => `
  ${scope} .jes-tg-lobby-grid,
  ${scope} .jes-tg-room-columns,
  ${scope} .jes-tg-dm-layout {
    grid-template-columns: minmax(0, 1fr);
  }
`;

/** 窄布局第二档（视口 ≤680px / 紧凑版）：表单、搜索行收成单列，卡片内边距和房间头部收紧。 */
const tightRules = (scope) => `
  ${scope} .jes-tg-form-grid,
  ${scope} .jes-tg-switch-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  ${scope} .jes-tg-search-row {
    grid-template-columns: minmax(0, 1fr);
  }
  ${scope} .jes-tg-search-row > button {
    height: auto;
  }
  ${scope} .jes-tg-card {
    padding: 12px !important;
  }
  ${scope} .jes-tg-room-hero {
    flex-direction: column !important;
  }
  ${scope} .jes-tg-account-tools {
    justify-content: flex-start;
  }
  ${scope} .jes-tg-create-playlist {
    grid-template-columns: minmax(0, 1fr);
  }
`;

export const TOGETHER_STYLE = `
.jes-tg {
  --tg-accent: var(--folium-accent, #8b5cf6);
  --tg-accent-soft: rgba(139, 92, 246, 0.14);
  --tg-accent-soft: color-mix(in srgb, var(--tg-accent) 16%, transparent);
  --tg-border: rgba(127, 127, 127, 0.24);
  --tg-border-strong: rgba(127, 127, 127, 0.4);
  --tg-surface: rgba(127, 127, 127, 0.07);
  --tg-surface-2: rgba(127, 127, 127, 0.11);
  --tg-input: rgba(127, 127, 127, 0.09);
  --tg-muted: 0.66;
  --tg-radius: 12px;
  --tg-radius-sm: 9px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-sizing: border-box;
  width: 100%;
  max-width: 1100px;
  margin: 0 auto;
  padding: 0 0 28px;
  font-family: var(--folium-font, inherit);
  font-size: 13px;
  line-height: 1.5;
  color: inherit;
}
.jes-tg *,
.jes-tg *::before,
.jes-tg *::after {
  box-sizing: border-box;
}
.jes-tg .jes-tg-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* ---------------------------------------------------------------- 页头 */
.jes-tg .jes-tg-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 18px;
  flex-wrap: wrap;
  padding: 2px 2px 0;
}
.jes-tg .jes-tg-brand {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 280px;
  min-width: 0;
}
.jes-tg .jes-tg-title {
  margin: 0;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.25;
}
.jes-tg .jes-tg-subtitle {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  opacity: var(--tg-muted);
  max-width: 64ch;
}
.jes-tg .jes-tg-pill {
  align-self: center;
  gap: 8px !important;
  padding: 6px 12px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: 999px !important;
  background: var(--tg-surface) !important;
  font-size: 11px !important;
  line-height: 1.4;
}
.jes-tg .jes-tg-pill > span {
  font-size: 11px !important;
}

/* ---------------------------------------------------------------- 卡片与标题 */
.jes-tg .jes-tg-card {
  display: flex;
  flex-direction: column;
  gap: 12px !important;
  min-width: 0;
  padding: 14px 16px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: var(--tg-radius) !important;
  background: var(--tg-surface) !important;
}
.jes-tg .jes-tg-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
}
.jes-tg .jes-tg-card-title {
  font-size: 13px !important;
  font-weight: 600 !important;
  line-height: 1.4;
}
.jes-tg .jes-tg-subtitle-heading {
  font-size: 12px !important;
  font-weight: 600 !important;
  line-height: 1.4;
  margin-top: 4px;
}
.jes-tg .jes-tg-muted {
  font-size: 11px !important;
  opacity: var(--tg-muted);
  line-height: 1.5;
}
.jes-tg .jes-tg-empty {
  font-size: 12px;
  line-height: 1.5;
  opacity: var(--tg-muted);
}
.jes-tg .jes-tg-empty-state {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 22px 18px !important;
  text-align: center;
  align-items: center;
}

/* ---------------------------------------------------------------- 标签页 */
.jes-tg .jes-tg-tabs {
  position: sticky;
  top: 0;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  padding: 8px !important;
  border: 1px solid var(--tg-border);
  border-radius: var(--tg-radius);
  background: rgba(127, 127, 127, 0.09);
  backdrop-filter: blur(10px);
}
.jes-tg .jes-tg-tab-wrap {
  position: relative;
  display: inline-flex;
}
.jes-tg .jes-tg-tab {
  font-family: inherit !important;
  font-size: 12px !important;
  font-weight: 500 !important;
  line-height: 1.3 !important;
  padding: 6px 14px !important;
  border-radius: 999px !important;
  border: 1px solid transparent !important;
  background: transparent !important;
  color: inherit !important;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.jes-tg .jes-tg-tab:hover {
  background: var(--tg-surface-2) !important;
}
.jes-tg .jes-tg-tab.is-active {
  background: var(--tg-accent-soft) !important;
  border-color: var(--tg-accent) !important;
  font-weight: 600 !important;
}
.jes-tg .jes-tg-tab-badge {
  position: absolute;
  top: -5px;
  right: -5px;
  min-width: 14px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--tg-accent);
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
  line-height: 1.5;
  text-align: center;
  pointer-events: none;
}

/* ---------------------------------------------------------------- 分段按钮 */
.jes-tg .jes-tg-segmented {
  display: inline-flex;
  align-self: flex-start;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--tg-border);
  border-radius: 11px;
  background: var(--tg-surface-2);
  flex-wrap: wrap;
}
.jes-tg .jes-tg-seg-btn {
  font-family: inherit !important;
  font-size: 12px !important;
  font-weight: 500 !important;
  line-height: 1.3 !important;
  padding: 5px 12px !important;
  border-radius: 8px !important;
  border: 1px solid transparent !important;
  background: transparent !important;
  color: inherit !important;
  cursor: pointer;
  white-space: nowrap;
}
.jes-tg .jes-tg-seg-btn:hover {
  background: var(--tg-surface) !important;
}
.jes-tg .jes-tg-seg-btn.is-active {
  background: var(--tg-accent-soft) !important;
  border-color: var(--tg-accent) !important;
  font-weight: 600 !important;
}

/* ---------------------------------------------------------------- 栅格 */
.jes-tg .jes-tg-grid {
  display: grid;
  gap: 14px;
  align-items: start;
}
.jes-tg .jes-tg-lobby-grid {
  grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
}
.jes-tg .jes-tg-room-columns {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.jes-tg .jes-tg-col {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.jes-tg .jes-tg-dm-layout {
  display: grid;
  grid-template-columns: minmax(190px, 240px) minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}
.jes-tg .jes-tg-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px 12px;
  align-items: start;
}
.jes-tg .jes-tg-form-grid.jes-tg-form-single {
  grid-template-columns: minmax(0, 1fr);
}
.jes-tg .jes-tg-switch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 16px;
  align-items: start;
}
.jes-tg .jes-tg-span-all {
  grid-column: 1 / -1;
}
.jes-tg .jes-tg-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.jes-tg .jes-tg-form-stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

/* ---------------------------------------------------------------- 输入与按钮 */
.jes-tg input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']),
.jes-tg textarea,
.jes-tg select {
  font-family: inherit !important;
  font-size: 12px !important;
  line-height: 1.45 !important;
  padding: 7px 10px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: var(--tg-radius-sm) !important;
  background: var(--tg-input) !important;
  color: inherit !important;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
}
.jes-tg input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']):focus,
.jes-tg textarea:focus,
.jes-tg select:focus {
  border-color: var(--tg-accent) !important;
  box-shadow: 0 0 0 3px var(--tg-accent-soft) !important;
  background: var(--tg-surface-2) !important;
}
.jes-tg input:disabled,
.jes-tg textarea:disabled,
.jes-tg select:disabled {
  cursor: not-allowed;
}
.jes-tg label {
  min-width: 0;
  font-family: inherit !important;
}
.jes-tg button {
  font-family: inherit !important;
  font-size: 12px !important;
  line-height: 1.3 !important;
  padding: 6px 12px !important;
  border-radius: var(--tg-radius-sm) !important;
  background: var(--tg-surface-2) !important;
  color: inherit !important;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.jes-tg button:hover:not(:disabled) {
  background: var(--tg-accent-soft) !important;
}
.jes-tg button:focus-visible {
  outline: 2px solid var(--tg-accent);
  outline-offset: 2px;
}
.jes-tg button:disabled {
  cursor: not-allowed;
}
.jes-tg .jes-tg-primary {
  background: var(--tg-accent) !important;
  border-color: transparent !important;
  color: #ffffff !important;
  font-weight: 600 !important;
}
.jes-tg .jes-tg-primary:hover:not(:disabled) {
  filter: brightness(1.08);
}
.jes-tg .jes-tg-ghost {
  background: transparent !important;
}

/* ---------------------------------------------------------------- 折叠区 */
.jes-tg .jes-tg-disclosure {
  margin: 0;
  padding: 0 !important;
  overflow: hidden;
  border: 1px solid var(--tg-border) !important;
  border-radius: var(--tg-radius) !important;
  background: var(--tg-surface) !important;
}
.jes-tg .jes-tg-disclosure > summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 14px;
  cursor: pointer;
  user-select: none;
  list-style: none;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
}
.jes-tg .jes-tg-disclosure > summary::-webkit-details-marker {
  display: none;
}
.jes-tg .jes-tg-disclosure > summary::before {
  content: '\\25B8';
  flex: 0 0 auto;
  font-size: 10px;
  opacity: 0.6;
  transition: transform 0.15s;
}
.jes-tg .jes-tg-disclosure[open] > summary::before {
  transform: rotate(90deg);
}
.jes-tg .jes-tg-disclosure > div {
  display: flex;
  flex-direction: column;
  gap: 10px !important;
  margin-top: 0 !important;
  padding: 12px 14px 14px !important;
  border-top: 1px solid var(--tg-border);
}
.jes-tg .jes-tg-side-disclosure {
  background: var(--tg-surface) !important;
}

/* ---------------------------------------------------------------- 账户条 */
.jes-tg .jes-tg-accountbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px 14px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border: 1px solid var(--tg-border);
  border-radius: var(--tg-radius);
  background: var(--tg-surface);
}
.jes-tg .jes-tg-userchip {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 240px;
}
.jes-tg .jes-tg-user-name {
  font-size: 13px !important;
  font-weight: 600 !important;
  line-height: 1.3;
}
.jes-tg .jes-tg-user-handle {
  font-size: 11px !important;
  opacity: var(--tg-muted);
  line-height: 1.3;
}
.jes-tg .jes-tg-account-tools {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
  min-width: 0;
  flex: 0 1 auto;
}
.jes-tg .jes-tg-account-tools .jes-tg-disclosure {
  max-width: 100%;
  min-width: 0;
  border-radius: 999px !important;
  background: var(--tg-surface-2) !important;
  border-color: var(--tg-border) !important;
}
.jes-tg .jes-tg-account-tools .jes-tg-disclosure > summary {
  padding: 5px 12px;
  font-size: 11px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.jes-tg .jes-tg-account-tools .jes-tg-disclosure[open] {
  border-radius: var(--tg-radius) !important;
  background: var(--tg-surface) !important;
  max-width: 100%;
}
.jes-tg .jes-tg-account-tools .jes-tg-disclosure > div {
  padding: 12px !important;
  min-width: 240px;
  max-width: 100%;
}
.jes-tg .jes-tg-announcement {
  gap: 8px !important;
  padding: 8px 12px !important;
  border-radius: var(--tg-radius) !important;
  border: 1px solid var(--tg-border) !important;
  background: var(--tg-surface-2) !important;
  font-size: 12px;
}

/* ---------------------------------------------------------------- 登录 / 同意 */
.jes-tg .jes-tg-auth {
  align-items: center;
  gap: 12px;
}
.jes-tg .jes-tg-auth-card,
.jes-tg .jes-tg-server-card {
  width: 100%;
  max-width: 460px;
  margin: 0 auto;
}
.jes-tg .jes-tg-auth-card {
  gap: 14px !important;
}
.jes-tg .jes-tg-server-card {
  max-width: 460px;
  padding: 12px 14px !important;
  background: transparent !important;
  border-style: dashed !important;
}
.jes-tg .jes-tg-auth-message {
  font-size: 11px !important;
  line-height: 1.5;
  min-height: 16px;
}
.jes-tg .jes-tg-consent {
  align-items: center;
}
.jes-tg .jes-tg-gate {
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  gap: 10px !important;
  padding: 18px 20px !important;
}
.jes-tg .jes-tg-gate-title {
  font-size: 15px !important;
  font-weight: 600 !important;
  line-height: 1.45;
}
.jes-tg .jes-tg-doc {
  max-height: 260px !important;
  padding: 10px 12px !important;
  border-radius: 10px !important;
  background: var(--tg-input) !important;
  border: 1px solid var(--tg-border) !important;
  font-size: 12px !important;
  line-height: 1.65 !important;
}
.jes-tg .jes-tg-checkrow {
  font-size: 12px !important;
  line-height: 1.5;
}
.jes-tg .jes-tg-declined {
  gap: 8px !important;
  padding: 10px 12px;
  border: 1px solid var(--tg-border);
  border-radius: 10px;
  background: var(--tg-surface-2);
}

/* ---------------------------------------------------------------- 列表行 */
.jes-tg .jes-tg-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.jes-tg .jes-tg-list-item,
.jes-tg .jes-tg-room-item {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 10px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: 10px !important;
  background: var(--tg-surface-2) !important;
}
.jes-tg .jes-tg-room-item {
  align-items: flex-start;
}
.jes-tg .jes-tg-row-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
  margin-left: auto;
}

/* ---------------------------------------------------------------- 大厅 */
.jes-tg .jes-tg-public-rooms {
  min-height: 120px;
}
.jes-tg .jes-tg-join-card {
  gap: 10px !important;
}
.jes-tg .jes-tg-settings-card {
  gap: 8px !important;
}
.jes-tg .jes-tg-side-disclosure {
  padding: 0 !important;
}
.jes-tg .jes-tg-create-room > div {
  gap: 14px !important;
}

/* ---------------------------------------------------------------- 房间 */
.jes-tg .jes-tg-room-content {
  gap: 14px;
}
.jes-tg .jes-tg-room-toolbar {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.jes-tg .jes-tg-room-hero-host {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.jes-tg .jes-tg-room-hero {
  display: flex !important;
  flex-direction: row !important;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 18px !important;
  padding: 16px 18px !important;
}
.jes-tg .jes-tg-room-info {
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1 1 320px;
  min-width: 0;
}
.jes-tg .jes-tg-room-join {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 0 1 220px;
  min-width: 180px;
}
.jes-tg .jes-tg-room-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.jes-tg .jes-tg-room-title {
  font-size: 18px !important;
  font-weight: 700 !important;
  line-height: 1.3;
}
.jes-tg .jes-tg-members-count {
  font-size: 11px !important;
  opacity: var(--tg-muted);
  padding: 2px 8px;
  border: 1px solid var(--tg-border);
  border-radius: 999px;
}
.jes-tg .jes-tg-code-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.jes-tg .jes-tg-room-code {
  font-size: 20px !important;
  letter-spacing: 4px !important;
  font-weight: 700;
}
.jes-tg .jes-tg-invite-link {
  font-size: 11px !important;
  opacity: var(--tg-muted);
  word-break: break-all;
  line-height: 1.45;
}
.jes-tg .jes-tg-announcement-block {
  padding: 8px 10px !important;
  border-radius: 10px !important;
  border: 1px solid var(--tg-border) !important;
  background: var(--tg-surface-2) !important;
  font-size: 12px !important;
  line-height: 1.55 !important;
}
.jes-tg .jes-tg-description {
  font-size: 12px !important;
  opacity: 0.85;
  line-height: 1.5;
}
.jes-tg .jes-tg-qr {
  align-items: flex-start;
  gap: 6px !important;
}
.jes-tg .jes-tg-qr canvas {
  border-radius: 10px;
  border: 1px solid var(--tg-border);
  background: #ffffff;
}
.jes-tg .jes-tg-now-song {
  font-size: 18px !important;
  font-weight: 700 !important;
  line-height: 1.35;
}
.jes-tg .jes-tg-role-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 9px;
  border: 1px solid var(--tg-border);
  border-radius: 999px;
  font-size: 11px !important;
  opacity: var(--tg-muted);
  white-space: nowrap;
}
.jes-tg .jes-tg-controls {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.jes-tg .jes-tg-progress {
  gap: 6px !important;
}
.jes-tg .jes-tg-lyrics-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 12px;
  border-top: 1px solid var(--tg-border);
}
.jes-tg .jes-tg-lyrics-host {
  padding: 6px 10px !important;
  border-radius: 10px !important;
  border: 1px solid var(--tg-border) !important;
  background: var(--tg-input) !important;
}
.jes-tg .jes-tg-search-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(130px, 190px) auto;
  gap: 8px;
  align-items: end;
}
.jes-tg .jes-tg-search-row > button {
  height: 31px;
  align-self: end;
}
.jes-tg .jes-tg-search-row select {
  width: 100%;
  max-width: 100% !important;
}
.jes-tg .jes-tg-inline-form {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: flex-end;
}
.jes-tg .jes-tg-inline-form > * {
  flex: 1 1 160px;
  min-width: 0;
}
.jes-tg .jes-tg-inline-form > button {
  flex: 0 0 auto;
  align-self: flex-end;
}
.jes-tg .jes-tg-messages {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 240px;
  overflow-y: auto;
  padding: 8px 10px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: 10px !important;
  background: var(--tg-input) !important;
}
.jes-tg .jes-tg-composer {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}
.jes-tg .jes-tg-composer > div:first-child {
  flex: 1 1 200px;
  min-width: 140px;
}
.jes-tg .jes-tg-settings-host {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.jes-tg .jes-tg-room-settings-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.jes-tg .jes-tg-match-card {
  gap: 8px !important;
}
.jes-tg .jes-tg-diag-row {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  padding: 6px 10px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: 8px !important;
  font-size: 11px !important;
  line-height: 1.5;
}

/* ---------------------------------------------------------------- 私信 / 歌单 / 历史 / 通知 */
.jes-tg .jes-tg-dm-sidebar {
  gap: 8px !important;
  padding: 10px !important;
}
.jes-tg .jes-tg-dm-main {
  gap: 10px !important;
}
.jes-tg .jes-tg-conversation-item {
  width: 100% !important;
  display: flex !important;
  align-items: center !important;
  gap: 8px !important;
  padding: 7px 9px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: 9px !important;
  background: transparent !important;
  text-align: left;
  font-size: 12px !important;
  font-weight: 400 !important;
}
.jes-tg .jes-tg-conversation-item:hover {
  background: var(--tg-surface-2) !important;
}
.jes-tg .jes-tg-conversation-item.is-active {
  border-color: var(--tg-accent) !important;
  background: var(--tg-accent-soft) !important;
  font-weight: 600 !important;
}
.jes-tg .jes-tg-create-playlist {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px;
  align-items: end;
}
.jes-tg .jes-tg-playlist-item {
  align-items: flex-start;
}
.jes-tg .jes-tg-history-item {
  font-size: 11px !important;
  opacity: 0.86;
  padding: 7px 10px !important;
  border: 1px solid var(--tg-border) !important;
  border-radius: 8px !important;
  line-height: 1.5;
}

/* ---------------------------------------------------------------- 响应式：整页在窄窗口下 */
@media (max-width: 900px) {${narrowRules('.jes-tg')}}
@media (max-width: 680px) {${tightRules('.jes-tg')}}

/* ---------------------------------------------------------------- 紧凑版：播放页右侧面板的标签页 */
.jes-tg.is-compact {
  max-width: none;
  gap: 10px;
  padding: 0 0 16px;
  font-size: 12px;
}
.jes-tg.is-compact .jes-tg-body {
  gap: 10px;
}
.jes-tg.is-compact .jes-tg-header {
  padding: 0;
}
.jes-tg.is-compact .jes-tg-title {
  font-size: 15px;
}
/* 副标题说的都在首页整页里；面板里寸土寸金，只留标题与连接状态。 */
.jes-tg.is-compact .jes-tg-subtitle {
  display: none;
}
/* 面板本来就窄，登录卡与同意门不再限宽居中。 */
.jes-tg.is-compact .jes-tg-auth-card,
.jes-tg.is-compact .jes-tg-server-card,
.jes-tg.is-compact .jes-tg-gate {
  max-width: none;
}
.jes-tg.is-compact .jes-tg-gate {
  padding: 12px 14px !important;
}
${narrowRules('.jes-tg.is-compact')}
${tightRules('.jes-tg.is-compact')}
`;

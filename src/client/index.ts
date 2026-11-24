/**
 * @kewen/dsh-sidebar-plus Client Plugin (v0.2.8)
 * macOS 三栏壳层合成层动效与三态工作台引擎（左侧栏开合 / 分栏伴生 / 宽幅工作台 / 极致沉浸）
 *
 * 实现要点：
 * - 选择器锚定 DSH 宿主稳定 data 属性与相邻兄弟拓扑（零嵌套 :has()、零脆弱构建哈希依赖）
 * - 侧栏与右栏宽度直接解析 frame 内联 gridTemplateColumns（宿主 computeColumns 的结果）
 * - 离散开合与三态切换全部采用「第 0 帧单次排版 + GPU WAAPI 合成层 FLIP 滑行」，
 *   彻底根除 grid-template-columns / max-width / padding-right 300ms 逐帧同步重排与黑缝撕裂
 * - 全屏工作台落定后挂载 [data-dsh-sp-fs-settled] 开启底层聊天 content-visibility: hidden 免后台重排
 * - 拖拽期间通过 @kewen/dsh-ui 的 beginGlobalDrag() 挂载引用计数 html[data-dsh-dragging] 护盾，1:1 实时跟手
 * - 卸载时同步还原全部 DOM 副作用（样式 + CSS 变量 + 合成层动画 + 监听 + observer）
 */

import { beginGlobalDrag } from '@kewen/dsh-ui/host-bridge'
import { injectPluginStyles } from '@kewen/dsh-ui/style-sheet'
import {
  CARD_ATTR,
  CARD_BG_VAR,
  captureAnchors,
  findCenterCol,
  findRightCol,
  findSidebarCol,
  FLIGHT_ATTR,
  FS_EXITING_ATTR,
  FS_LEFT_EXPANDING_ATTR,
  FS_SETTLED_ATTR,
  LAST_SIDEBAR_W_VAR,
  LEFT_CLOSE_W_VAR,
  LEFT_CLOSING_ATTR,
  LEFT_DELTA_VAR,
  LEFT_EXPANDING_ATTR,
  RIGHT_CLOSING_ATTR,
  RIGHT_CLOSING_FS_ATTR,
  RIGHT_DELTA_VAR,
  RIGHT_OPENING_ATTR,
  scaleFlightDuration,
  SCROLL_PAD_L_VAR,
  SCROLL_PAD_R_VAR,
  SHELL_EASING,
  ShellMotionEngine,
  type ShellAnchorsSnapshot,
  type ShellStateSnapshot,
} from './shell-motion'

// ---------------------------------------------------------------------------
// 常量：DSH 布局与合成层契约
// ---------------------------------------------------------------------------

export const STYLE_ID = '@kewen/dsh-sidebar-plus'

/** 插件自定义 CSS 变量（写入 documentElement） */
export const WIDTH_VAR = '--dsh-active-sidebar-width'

/** 启用 macOS 壳层 GPU 合成层瞬时提交与 WAAPI 动画的根属性 */
export const COMPOSITOR_ATTR = 'data-dsh-sp-compositor'

export {
  CARD_ATTR,
  FLIGHT_ATTR,
  FS_EXITING_ATTR,
  FS_SETTLED_ATTR,
  LEFT_CLOSING_ATTR,
  LEFT_EXPANDING_ATTR,
  RIGHT_CLOSING_ATTR,
  RIGHT_OPENING_ATTR,
  scaleFlightDuration,
  SHELL_EASING,
}

/** DSH 侧栏初始宽度（与 layoutInfo.sidebar 默认值一致），仅作 JS 写入前的回退 */
const DSH_SIDEBAR_DEFAULT_PX = 280
const DSH_RIGHTBAR_DEFAULT_PX = 480

/** 捕获态预快照有效时间窗（毫秒）：覆盖真实点击/快捷键，超时则使用稳态缓存快照 */
const INPUT_CAPTURE_TTL_MS = 180

const SEL = {
  frame: ':has(> [data-shell-overlay])',
  overlay: '[data-shell-overlay]',
  sidebar: ':has(+ * + [data-rightbar-col])',
  center: ':has(+ [data-rightbar-col])',
  rightCol: '[data-rightbar-col]',
  leading: '[data-shell-leading]',
  session: '[data-sidebar-right-session]:not([hidden])',
  panel: '[data-sidebar-right-panel="fullscreen"]',
  anyPanel: '[data-sidebar-right-panel]',
} as const

const STRIP_INLINE_START_EXPANDED_PX = 10
const LEADING_LAYER_OVER_FULLSCREEN = 41

// ---------------------------------------------------------------------------
// CSS 注入
// ---------------------------------------------------------------------------

const D = '[data-platform="darwin"]'
const F = `${D} ${SEL.frame}`
const P = `${SEL.session} ${SEL.panel}`
const COL0 = '[data-dockkit-host="dock"][data-dockkit-column="0"]'
const COMP = `html${D}[${COMPOSITOR_ATTR}]`
const CF = `${COMP} ${SEL.frame}`

export const SIDEBAR_PLUS_CSS = `
/* ========== 0. 全局拖拽防吞指针护盾（与 beginGlobalDrag 联动，独立运行时亦生效） ========== */
html[data-dsh-dragging],
html[data-dsh-dragging] * {
  user-select: none !important;
}
html[data-dsh-dragging] iframe {
  pointer-events: none !important;
}

/* ========== 0b. 合成层动态几何变量默认值 ========== */
${COMP} {
  ${LEFT_DELTA_VAR}: 0px;
  ${LEFT_CLOSE_W_VAR}: 280px;
  ${LAST_SIDEBAR_W_VAR}: 280px;
  ${RIGHT_DELTA_VAR}: 0px;
  ${SCROLL_PAD_L_VAR}: 0px;
  ${SCROLL_PAD_R_VAR}: 0px;
  ${CARD_BG_VAR}: var(--dsw-alias-bg-base);
}

/* 隔离主区内部 sticky 输入框座（z-index: 9），防止其逃逸至根层叠上下文穿透全屏工作台面板 */
${CF} > ${SEL.center} {
  isolation: isolate;
}
/* 非壁纸圆角卡片模式下：将 ConversationRoot ([data-phase]) 的直角实色底上移至外层 15px 圆角 _centerCol，
   修复 _centerCol 为绕开 kClipPath 设为 overflow: visible 后子层直角背景溢出吞掉四个内圆角的问题 */
${COMP}:not([data-hs-wallpaper]):not([data-fullscreen]) ${SEL.frame}[${CARD_ATTR}] > ${SEL.center} {
  background: var(--dsw-alias-bg-base);
}
${COMP}:not([data-fullscreen]) ${SEL.frame}[${CARD_ATTR}] > ${SEL.center} [data-phase] {
  background: transparent !important;
}
${CF}[data-rightbar-fullscreen] ${SEL.panel} {
  z-index: 40 !important;
}
${CF}[${FLIGHT_ATTR}] [data-dockkit-strip-chrome] {
  position: relative;
  z-index: 2;
  background: var(--dsw-alias-bg-base);
}

/* ========== 1. 遮罩：全屏面板落定后隐藏底层聊天区（保留精确 scrollTop 几何避免退出全屏时滚动跳位） ========== */
${F}[data-rightbar-fullscreen]:not([${FLIGHT_ATTR}]):has(${P}) > ${SEL.center},
${F}[${FS_SETTLED_ATTR}]:has(${P}) > ${SEL.center} {
  visibility: hidden !important;
  pointer-events: none !important;
}

/* ========== 2. 布局：全屏面板让出左侧栏 ========== */
${F} ${P} {
  max-width: calc(100vw - var(${WIDTH_VAR}, ${DSH_SIDEBAR_DEFAULT_PX}px)) !important;
  transition: max-width var(--ds-transition-duration-slow, 0.3s) var(--dsh-ease-out, var(--ds-ease-in-out, ease-in-out)) !important;
}
${F}[data-dragging] ${P} {
  transition: none !important;
}

/* ========== 2b. GPU 合成层单次排版接管：消除 300ms 逐帧网格/列宽/内边距主线程重排 ========== */
${CF}:not([data-sidebar-drawer]),
${CF}:not([data-sidebar-drawer]) > *,
${CF} ${P},
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar} > :first-child,
${CF} ${SEL.anyPanel} [data-dockkit-host="dock"],
${CF} ${SEL.anyPanel} [data-dockkit-empty],
${CF} ${SEL.anyPanel} [data-dockkit-divider] {
  transition: none !important;
}

/* 飞行期间冻结 SessionInfo 在滚动区上的 padding-right 过渡，使第 0 帧 Last 测量一步到位；
   同时锁定横向 overflow-x: hidden，防止正方向 FLIP 位移（如左栏收起时输入框层向右平移）撑大 scrollWidth 闪现底部横向滚动条把页面往上顶 */
${CF}[${FLIGHT_ATTR}] [data-conversation-scroll] {
  transition: none !important;
  overflow-x: hidden !important;
}
${CF}[${FLIGHT_ATTR}] [data-width-handle] {
  transition: none !important;
}
${CF}[${FLIGHT_ATTR}]:not([${FS_LEFT_EXPANDING_ATTR}]) ${P} [data-dockkit-pane] > :not(:has([data-dockkit-strip])) {
  overflow-x: hidden !important;
}

/* macOS 桌面无收起图标轨（collapsedWidth=0）：保持收起侧栏内部列表固定展开宽度并启用 content-visibility，
   避免每次收起/展开触发 0px <-> 280px 全量列表重排与 150ms 半途卸载跳动 */
${CF}:not([data-sidebar-drawer])[data-sidebar-collapsed] > ${SEL.sidebar}:not([${LEFT_CLOSING_ATTR}]) > :first-child {
  width: var(${LAST_SIDEBAR_W_VAR}, 280px) !important;
  padding: 6px var(--dsh-sidebar-inline-padding, 8px) !important;
  content-visibility: hidden;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar} [class*="_wide"] {
  animation: none !important;
}

/* 左侧栏收起滑出态：脱离 0px 网格轨道，冻结内部列表宽度与不透明度直至滑出视口 */
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_CLOSING_ATTR}] {
  position: absolute !important;
  top: 0 !important;
  bottom: 0 !important;
  left: 0 !important;
  z-index: 16 !important;
  overflow: visible !important;
  background: var(--dsw-specific-sidebar-fill) !important;
  pointer-events: none !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_CLOSING_ATTR}] > :first-child {
  width: var(${LEFT_CLOSE_W_VAR}, 280px) !important;
  padding: 6px var(--dsh-sidebar-inline-padding, 8px) !important;
  overflow: hidden !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_CLOSING_ATTR}] > :first-child > * {
  opacity: 1 !important;
  transition: none !important;
  animation: none !important;
}

/* 左侧栏展开滑入态：保持在主区延伸衬底之上滑入 */
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_EXPANDING_ATTR}] {
  position: relative !important;
  z-index: 16 !important;
  overflow: visible !important;
  background: var(--dsw-specific-sidebar-fill) !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_EXPANDING_ATTR}] > :first-child {
  overflow: hidden !important;
}
${CF}[data-rightbar-fullscreen]:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_CLOSING_ATTR}],
${CF}[data-rightbar-fullscreen]:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_EXPANDING_ATTR}] {
  z-index: 42 !important;
  border-right: 0.5px solid var(--dsw-alias-border-l3) !important;
}
/* 极致沉浸 -> 宽幅全屏（⌘B 展开左侧栏）：放开全屏面板左侧裁剪并向左铺平底色，消除侧栏滑入途中的暗色裂隙与标签截断 */
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P},
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P} [data-dockkit-host="dock"][data-dockkit-column="0"],
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P} [data-dockkit-pane],
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P} [data-dockkit-pane] > :has([data-dockkit-strip]),
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P} [data-dockkit-pane] > :not(:has([data-dockkit-strip])):has([class*="_guide"]),
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P} [data-sidebar-right-tab] {
  overflow: visible !important;
}
${CF}[${FS_LEFT_EXPANDING_ATTR}] ${P}::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(-1 * var(${LAST_SIDEBAR_W_VAR}, 280px));
  width: calc(var(${LAST_SIDEBAR_W_VAR}, 280px) + 2px);
  background: var(--dsw-alias-bg-base);
  pointer-events: none;
  z-index: -1;
}

/* Inset 圆角卡片模式下：左侧栏右缘携带 15px 同心凹角遮罩帽，使主区左圆角随 translate3d 丝滑平移零重绘 */
${CF}[${CARD_ATTR}]:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_CLOSING_ATTR}]::after,
${CF}[${CARD_ATTR}]:not([data-sidebar-drawer]) > ${SEL.sidebar}[${LEFT_EXPANDING_ATTR}]::after {
  content: "";
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: calc(100% + 0.5px);
  width: 15px;
  border-radius: 15px 0 0 15px; /* dsh-allow-corner */
  corner-shape: superellipse(1.7); /* dsh-allow-corner */
  box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l3), -8px 0 0 8px var(--dsw-specific-sidebar-fill); /* dsh-allow-optical */
  clip-path: inset(-6px 0px -6px -2px);
  pointer-events: none;
}

/* 左侧栏展开期间：主区卡片底色与标题栏/滚动裁剪盒等量向左无排版延伸覆盖待揭开区间，由滑入的左侧栏自然遮蔽推进 */
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] {
  position: relative !important;
  isolation: isolate;
  overflow: visible !important;
  border-top-left-radius: 0 !important; /* dsh-allow-corner */
  border-bottom-left-radius: 0 !important; /* dsh-allow-corner */
}
${CF}[${CARD_ATTR}]:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] {
  box-shadow: 0.5px 0 0 0 var(--dsw-alias-border-l3), 0 -0.5px 0 0 var(--dsw-alias-border-l3), 0 0.5px 0 0 var(--dsw-alias-border-l3) !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] [data-phase="active"],
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] [data-conversation-content] {
  overflow: visible !important;
  border-top-left-radius: 0 !important; /* dsh-allow-corner */
  border-bottom-left-radius: 0 !important; /* dsh-allow-corner */
}
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] [data-window-drag] {
  margin-left: calc(-1 * var(${LEFT_DELTA_VAR}, 0px)) !important;
  padding-left: calc(20px + var(${LEFT_DELTA_VAR}, 0px)) !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] [data-conversation-scroll]:not(:has([data-conversation-composer-overlay])) {
  margin-left: calc(-1 * var(${LEFT_DELTA_VAR}, 0px)) !important;
  padding-left: calc(var(${SCROLL_PAD_L_VAR}, 0px) + var(${LEFT_DELTA_VAR}, 0px)) !important;
  overflow-x: hidden !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}] [data-conversation-scroll] [class*="_scroll"] {
  overflow-x: visible !important;
}
${CF}:not([data-sidebar-drawer]) > ${SEL.center}[${LEFT_EXPANDING_ATTR}]::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(-1 * var(${LEFT_DELTA_VAR}, 0px));
  width: calc(var(${LEFT_DELTA_VAR}, 0px) + 2px);
  background: var(${CARD_BG_VAR}, var(--dsw-alias-bg-base));
  box-shadow: 0 -0.5px 0 0 var(--dsw-alias-border-l3), 0 0.5px 0 0 var(--dsw-alias-border-l3);
  clip-path: inset(-2px 0px -2px 0px);
  pointer-events: none;
  z-index: -1;
}

/* 修复退出全屏后持久残留的 data-rightbar-instant 导致分栏右圆角裁切失效的问题 */
${CF}[${CARD_ATTR}]:not([data-rightbar-collapsed]):not([data-rightbar-fullscreen]):not([${FS_EXITING_ATTR}]) > ${SEL.rightCol},
${COMP}[data-hs-active]:not([data-fullscreen]) ${SEL.frame}:not([data-rightbar-collapsed]):not([data-rightbar-fullscreen]):not([${FS_EXITING_ATTR}]) > ${SEL.rightCol} {
  overflow: clip !important;
}

/* 全屏 -> 分栏收拢飞行态：锁定右栏为全屏宽度圆角视口，由内部 panel 纯 translate3d 丝滑向右收拢 */
${CF}[${FS_EXITING_ATTR}] > ${SEL.rightCol} {
  position: absolute !important;
  top: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  margin: 0 !important;
  overflow: clip !important;
  background: transparent !important;
  box-shadow: none !important;
  z-index: 30 !important;
  pointer-events: none !important;
}
${CF}[${CARD_ATTR}][${FS_EXITING_ATTR}] > ${SEL.rightCol} {
  top: 6px !important;
  right: 6px !important;
  bottom: 6px !important;
  border-radius: 0 15px 15px 0 !important; /* dsh-allow-corner */
  corner-shape: round !important; /* dsh-allow-corner */
}

/* 右侧栏打开期间：主区卡片底色与滚动裁剪盒等量向右延展（内边距同步补偿保持终态列宽 0 重排），彻底消除正文右侧腰斩截断与悬空滚动条 */
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}] {
  position: relative !important;
  isolation: isolate;
  overflow: visible !important;
}
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}] [data-phase="active"],
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}] [data-conversation-content] {
  overflow: visible !important;
  border-top-right-radius: 0 !important; /* dsh-allow-corner */
  border-bottom-right-radius: 0 !important; /* dsh-allow-corner */
}
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}] [data-window-drag] {
  margin-right: calc(-1 * var(${RIGHT_DELTA_VAR}, 0px)) !important;
  padding-right: calc(28px + var(${RIGHT_DELTA_VAR}, 0px)) !important;
}
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}] [data-conversation-scroll]:not(:has([data-conversation-composer-overlay])) {
  margin-right: calc(2px - var(${RIGHT_DELTA_VAR}, 0px)) !important;
  padding-right: calc(var(${SCROLL_PAD_R_VAR}, 0px) + var(${RIGHT_DELTA_VAR}, 0px)) !important;
  overflow-x: hidden !important;
}
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}] [data-conversation-scroll] [class*="_scroll"] {
  overflow-x: visible !important;
}
${CF} > ${SEL.center}[${RIGHT_OPENING_ATTR}]::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 100%;
  width: var(${RIGHT_DELTA_VAR}, 0px);
  background: var(${CARD_BG_VAR}, var(--dsw-alias-bg-base));
  box-shadow: 0 0 0 0.5px var(--dsw-alias-border-l3);
  clip-path: inset(-2px -2px -2px 0px);
  pointer-events: none;
  z-index: -1;
}
${CF}[${CARD_ATTR}] > ${SEL.center}[${RIGHT_OPENING_ATTR}]::after {
  border-radius: 0 15px 15px 0; /* dsh-allow-corner */
  corner-shape: superellipse(1.7); /* dsh-allow-corner */
}
${CF} > ${SEL.rightCol}[${RIGHT_OPENING_ATTR}] {
  background: transparent !important;
  box-shadow: none !important;
  z-index: 20 !important;
}

/* 右侧栏关闭滑出态：脱离 0px 网格轨道并压在常驻「对话信息」面板之上滑出，消除重影叠字 */
${CF} > ${SEL.rightCol}[${RIGHT_CLOSING_ATTR}] {
  position: absolute !important;
  top: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  margin: 0 !important;
  overflow: clip !important;
  background: transparent !important;
  box-shadow: none !important;
  z-index: 20 !important;
  pointer-events: none !important;
}
${COMP}:has([data-rightbar-col][${RIGHT_CLOSING_ATTR}]) .hs-info-panel {
  z-index: 12 !important;
}
${CF}[${CARD_ATTR}] > ${SEL.rightCol}[${RIGHT_CLOSING_ATTR}]:not([${RIGHT_CLOSING_FS_ATTR}]) {
  top: 6px !important;
  right: 6px !important;
  bottom: 6px !important;
  border-radius: 0 15px 15px 0 !important; /* dsh-allow-corner */
  corner-shape: round !important; /* dsh-allow-corner */
}
${CF} > ${SEL.rightCol}[${RIGHT_CLOSING_ATTR}][${RIGHT_CLOSING_FS_ATTR}] {
  z-index: 40 !important;
}
${CF} > ${SEL.rightCol}[${RIGHT_CLOSING_ATTR}] [data-dockkit-host="dock"],
${CF} > ${SEL.rightCol}[${RIGHT_CLOSING_ATTR}] [data-dockkit-empty],
${CF} > ${SEL.rightCol}[${RIGHT_CLOSING_ATTR}] [data-dockkit-divider] {
  transform: none !important;
  visibility: visible !important;
}

/* ========== 3. Chrome：dockkit column-0 的 inline-start 避让 ========== */
${F}:not([data-sidebar-collapsed]) ${P} ${COL0} {
  --dsh-dockkit-strip-inline-start: ${STRIP_INLINE_START_EXPANDED_PX}px !important;
}
${F}[data-sidebar-collapsed] ${P} ${COL0} {
  --dsh-dockkit-strip-inline-start: calc(var(--dsh-frame-leading-clearance, 160px) + ${STRIP_INLINE_START_EXPANDED_PX}px) !important;
}

/* ========== 4. 层级：折叠 + 全屏时左上角按钮不被 Tab 栏盖住 ========== */
${F}[data-rightbar-fullscreen]:has(${P}) > ${SEL.leading} {
  z-index: ${LEADING_LAYER_OVER_FULLSCREEN} !important;
}

/* ========== 5. 无障碍 ========== */
@media (prefers-reduced-motion: reduce) {
  ${F} ${P} {
    transition: none !important;
  }
}
html[data-dsh-reduce-motion] ${F} ${P} {
  transition: none !important;
}
`

export function injectSidebarPlusStyles(): () => void {
  return injectPluginStyles(STYLE_ID, SIDEBAR_PLUS_CSS)
}

// ---------------------------------------------------------------------------
// 侧栏宽度同步 + [data-dragging] 全局拖拽护盾 + 壳层 GPU 合成层 FLIP 控制器
// ---------------------------------------------------------------------------

/** 解析 `280px minmax(...) minmax(...)` 的第一列，失败返回 null */
export function parseSidebarColumn(gridTemplateColumns: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)px\b/.exec(gridTemplateColumns)
  return match ? Number(match[1]) : null
}

/** 解析 `... minmax(0px, 648px)` 或 `... 648px` 的第三列右栏轨道宽度，失败返回 null */
export function parseRightbarColumn(gridTemplateColumns: string): number | null {
  const minmaxMatch = /minmax\(\s*0(?:px)?\s*,\s*(\d+(?:\.\d+)?)px\s*\)\s*$/.exec(
    gridTemplateColumns,
  )
  if (minmaxMatch) return Number(minmaxMatch[1])
  const pxMatch = /\s(\d+(?:\.\d+)?)px\s*$/.exec(gridTemplateColumns)
  return pxMatch ? Number(pxMatch[1]) : null
}

export class SidebarWidthSync {
  private readonly root: HTMLElement
  private readonly doc: Document
  private readonly motion: ShellMotionEngine
  private frameEl: HTMLElement | null = null
  private lastWidth: number | null = null
  private lastNonZeroSidebarWidth = DSH_SIDEBAR_DEFAULT_PX
  private lastNonZeroRightWidth = DSH_RIGHTBAR_DEFAULT_PX
  private prevState: ShellStateSnapshot | null = null
  private steadyAnchors: ShellAnchorsSnapshot | null = null
  private inputAnchors: ShellAnchorsSnapshot | null = null
  private endDrag: (() => void) | null = null
  private frameObserver: MutationObserver | null = null
  private rootObserver: MutationObserver | null = null
  private probeObserver: MutationObserver | null = null
  private commitSeq = 0
  private pendingPrevState: ShellStateSnapshot | null = null
  private pendingFirstAnchors: ShellAnchorsSnapshot | null = null
  private listenersAttached = false
  private disposed = false

  constructor(root: HTMLElement, doc?: Document) {
    this.root = root
    this.doc = doc ?? root.ownerDocument ?? document
    this.motion = new ShellMotionEngine(this.doc, () => {
      if (!this.disposed && this.frameEl?.isConnected) {
        const state = this.readState(this.frameEl)
        this.motion.syncRestingAttributes(this.frameEl, state)
        this.steadyAnchors = captureAnchors(this.frameEl, this.doc)
      }
    })
  }

  private getMutationObserver(): typeof MutationObserver | null {
    const winMO = (
      this.doc.defaultView as (Window & { MutationObserver?: typeof MutationObserver }) | null
    )?.MutationObserver
    if (typeof winMO === 'function') return winMO
    return typeof MutationObserver === 'function' ? MutationObserver : null
  }

  start(): void {
    const MO = this.getMutationObserver()
    if (!MO) return
    if (this.isDarwin()) {
      this.root.setAttribute(COMPOSITOR_ATTR, '')
      this.attachInputCapture()
      this.rootObserver = new MO(() => {
        if (this.disposed || !this.frameEl) return
        const state = this.readState(this.frameEl)
        this.motion.syncRestingAttributes(this.frameEl, state)
      })
      this.rootObserver.observe(this.root, {
        attributes: true,
        attributeFilter: ['data-fullscreen', 'data-hs-active'],
      })
    }
    this.bind()
  }

  dispose(): void {
    this.disposed = true
    this.commitSeq += 1
    this.pendingPrevState = null
    this.pendingFirstAnchors = null
    this.detachInputCapture()
    this.releaseDrag()
    this.motion.dispose(this.frameEl)
    this.frameObserver?.disconnect()
    this.rootObserver?.disconnect()
    this.probeObserver?.disconnect()
    this.frameObserver = null
    this.rootObserver = null
    this.probeObserver = null
    this.frameEl = null
    this.prevState = null
    this.steadyAnchors = null
    this.inputAnchors = null
    this.root.removeAttribute(COMPOSITOR_ATTR)
    this.root.style.removeProperty(WIDTH_VAR)
    this.root.style.removeProperty(LAST_SIDEBAR_W_VAR)
  }

  private isDarwin(): boolean {
    return (
      this.root.getAttribute('data-platform') === 'darwin'
      || this.root.dataset?.platform === 'darwin'
    )
  }

  private onPreInput = (): void => {
    if (this.disposed || !this.frameEl || !this.frameEl.isConnected) return
    if (this.frameEl.hasAttribute('data-dragging')) return
    this.inputAnchors = captureAnchors(this.frameEl, this.doc)
  }

  private attachInputCapture(): void {
    if (this.listenersAttached) return
    const win = this.doc.defaultView
    if (!win || typeof win.addEventListener !== 'function') return
    this.listenersAttached = true
    win.addEventListener('pointerdown', this.onPreInput, { capture: true, passive: true })
    win.addEventListener('click', this.onPreInput, { capture: true, passive: true })
    win.addEventListener('keydown', this.onPreInput, { capture: true, passive: true })
  }

  private detachInputCapture(): void {
    if (!this.listenersAttached) return
    this.listenersAttached = false
    const win = this.doc.defaultView
    if (!win || typeof win.removeEventListener !== 'function') return
    win.removeEventListener('pointerdown', this.onPreInput, true)
    win.removeEventListener('click', this.onPreInput, true)
    win.removeEventListener('keydown', this.onPreInput, true)
  }

  private releaseDrag(): void {
    if (this.endDrag !== null) {
      const stop = this.endDrag
      this.endDrag = null
      stop()
    }
  }

  private findFrame(): HTMLElement | null {
    return this.doc.querySelector<HTMLElement>(SEL.overlay)?.parentElement ?? null
  }

  private readState(frame: HTMLElement): ShellStateSnapshot {
    const cols = frame.style.gridTemplateColumns
    const parsedLeft = parseSidebarColumn(cols)
    const parsedRight = parseRightbarColumn(cols)
    const sidebarDrawer = frame.hasAttribute('data-sidebar-drawer')
    const sidebarCollapsed =
      frame.hasAttribute('data-sidebar-collapsed')
      || (!sidebarDrawer && parsedLeft === 0)
    const rightCollapsed = frame.hasAttribute('data-rightbar-collapsed')
    const rightFullscreen = frame.hasAttribute('data-rightbar-fullscreen')

    const sidebarWidth =
      parsedLeft !== null
        ? parsedLeft
        : sidebarCollapsed
          ? 0
          : this.lastNonZeroSidebarWidth
    if (sidebarWidth > 0) {
      this.lastNonZeroSidebarWidth = sidebarWidth
      this.root.style.setProperty(LAST_SIDEBAR_W_VAR, `${Math.round(sidebarWidth)}px`)
    }

    let rightWidth = parsedRight !== null ? parsedRight : 0
    if (rightWidth <= 0 && !rightCollapsed && !rightFullscreen) {
      const rightCol = findRightCol(frame)
      const rectW = rightCol?.getBoundingClientRect?.().width ?? 0
      rightWidth = rectW > 0 ? rectW : this.lastNonZeroRightWidth
    }
    if (rightWidth > 0) {
      this.lastNonZeroRightWidth = rightWidth
    }

    const frameRectW = frame.getBoundingClientRect?.().width ?? 0
    const viewportWidth =
      frameRectW > 0 ? frameRectW : (this.doc.defaultView?.innerWidth ?? 0)

    const activeSessionId =
      frame.querySelector<HTMLElement>(SEL.session)?.dataset.sidebarRightSession ?? null
    const globalPanel = frame.querySelector('[data-global-panel]') !== null
    const sidebarCol = findSidebarCol(frame, findCenterCol(frame, findRightCol(frame)))
    const hasHarnessList = Boolean(sidebarCol?.querySelector('.hs-list-root'))
    const insetCard = hasHarnessList && !this.root.hasAttribute('data-fullscreen')

    return {
      sidebarCollapsed,
      sidebarDrawer,
      rightCollapsed,
      rightFullscreen,
      sidebarWidth,
      rightWidth,
      viewportWidth,
      activeSessionId,
      globalPanel,
      insetCard,
    }
  }

  private hasDiscreteToggle(prev: ShellStateSnapshot, curr: ShellStateSnapshot): boolean {
    return (
      prev.sidebarCollapsed !== curr.sidebarCollapsed
      || prev.rightCollapsed !== curr.rightCollapsed
      || prev.rightFullscreen !== curr.rightFullscreen
    )
  }

  private syncWidthVar(frame: HTMLElement): void {
    const width = parseSidebarColumn(frame.style.gridTemplateColumns)
    if (width === null || width === this.lastWidth) return
    this.lastWidth = width
    this.root.style.setProperty(WIDTH_VAR, `${Math.round(width)}px`)
  }

  private sync = (): void => {
    if (this.disposed || !this.frameEl) return
    const frame = this.frameEl
    const dragging = frame.hasAttribute('data-dragging')
    if (dragging) {
      if (this.endDrag === null) {
        this.endDrag = beginGlobalDrag(this.doc)
      }
      this.commitSeq += 1
      this.pendingPrevState = null
      this.pendingFirstAnchors = null
      if (this.motion.isFlying) {
        this.motion.cancelAll(frame)
      }
    } else {
      this.releaseDrag()
    }

    this.syncWidthVar(frame)

    const curr = this.readState(frame)
    const prev = this.pendingPrevState ?? this.prevState
    this.prevState = curr

    if (prev === null || dragging) {
      this.motion.syncRestingAttributes(frame, curr)
      if (!dragging) {
        this.steadyAnchors = captureAnchors(frame, this.doc)
      }
      return
    }

    // 视口尺寸同步变化的响应式自动折叠（拖窄系统窗口跨越断点）必须即时跟手，禁止缓动追边
    const viewportResized =
      prev.viewportWidth > 0
      && curr.viewportWidth > 0
      && Math.abs(curr.viewportWidth - prev.viewportWidth) > 2
    if (viewportResized || !this.hasDiscreteToggle(prev, curr)) {
      if (viewportResized && this.motion.isFlying) {
        this.motion.cancelAll(frame)
      }
      this.motion.syncRestingAttributes(frame, curr)
      if (!this.motion.isFlying) {
        this.steadyAnchors = captureAnchors(frame, this.doc)
      }
      return
    }

    // 若上一轮合成层飞行仍在半途被反向点击打断：先采集带实时 WAAPI 位移的屏幕坐标，再清理旧飞行
    const now = Date.now()
    let first = this.pendingFirstAnchors
    if (!first) {
      if (this.motion.isFlying) {
        first =
          this.inputAnchors && now - this.inputAnchors.capturedAt <= INPUT_CAPTURE_TTL_MS
            ? this.inputAnchors
            : captureAnchors(frame, this.doc, now)
      } else if (
        this.inputAnchors
        && now - this.inputAnchors.capturedAt <= INPUT_CAPTURE_TTL_MS
      ) {
        first = this.inputAnchors
      } else {
        first = this.steadyAnchors ?? captureAnchors(frame, this.doc, now)
      }
    }
    this.inputAnchors = null

    if (this.motion.isFlying) {
      this.motion.cancelAll(frame)
    }

    // 立即置位 FLIGHT_ATTR 冻结子层 CSS 过渡（使后续同轮 SessionInfo flushSync 零过渡一步到位）
    frame.setAttribute(FLIGHT_ATTR, '')
    this.pendingPrevState = prev
    this.pendingFirstAnchors = first
    const seq = ++this.commitSeq

    queueMicrotask(() => {
      if (this.disposed || seq !== this.commitSeq || !this.frameEl) return
      const activeFrame = this.frameEl
      const startPrev = this.pendingPrevState
      const startFirst = this.pendingFirstAnchors
      this.pendingPrevState = null
      this.pendingFirstAnchors = null
      if (!startPrev || !startFirst) return

      this.syncWidthVar(activeFrame)
      const finalCurr = this.readState(activeFrame)
      this.prevState = finalCurr

      if (
        activeFrame.hasAttribute('data-dragging')
        || !this.hasDiscreteToggle(startPrev, finalCurr)
      ) {
        activeFrame.removeAttribute(FLIGHT_ATTR)
        this.motion.syncRestingAttributes(activeFrame, finalCurr)
        this.steadyAnchors = captureAnchors(activeFrame, this.doc)
        return
      }

      this.motion.runTransition(
        activeFrame,
        startPrev,
        finalCurr,
        startFirst,
        this.lastNonZeroSidebarWidth,
        this.lastNonZeroRightWidth,
      )
      if (!this.motion.isFlying) {
        activeFrame.removeAttribute(FLIGHT_ATTR)
        this.steadyAnchors = captureAnchors(activeFrame, this.doc)
      }
    })
  }

  private bind = (): void => {
    if (this.disposed) return
    const MO = this.getMutationObserver()
    if (!MO) return
    if (this.frameEl?.isConnected) return
    const frame = this.findFrame()

    this.frameObserver?.disconnect()
    this.probeObserver?.disconnect()
    this.frameObserver = null
    this.frameEl = frame
    this.prevState = null
    this.steadyAnchors = null
    this.pendingPrevState = null
    this.pendingFirstAnchors = null

    if (!frame) {
      this.releaseDrag()
      this.probeObserver = new MO(this.bind)
      this.probeObserver.observe(this.root, { childList: true, subtree: true })
      return
    }

    this.frameObserver = new MO(this.sync)
    this.frameObserver.observe(frame, {
      attributes: true,
      attributeFilter: [
        'style',
        'data-dragging',
        'data-sidebar-collapsed',
        'data-sidebar-drawer',
        'data-rightbar-collapsed',
        'data-rightbar-fullscreen',
      ],
    })
    this.probeObserver = new MO(this.bind)
    this.probeObserver.observe(frame.parentNode ?? this.root, { childList: true })
    this.sync()
  }
}

function setupSidebarWidthSync(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}

  const root = document.documentElement
  if (root.dataset.platform !== 'darwin') return () => {}

  const sync = new SidebarWidthSync(root, document)
  sync.start()
  return () => sync.dispose()
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

interface PluginEffectHandle {
  (run: () => () => void, label?: string): void
}

export interface PluginContext {
  effect: PluginEffectHandle
}

export const inject = [
  'sidebarRight',
]

export function apply(ctx: PluginContext): void {
  try {
    ctx.effect(() => {
      const cleanupStyles = injectSidebarPlusStyles()
      const cleanupSync = setupSidebarWidthSync()
      return () => {
        cleanupStyles()
        cleanupSync()
      }
    }, 'sidebar-plus: core layout effect')
  } catch (e) {
    console.warn('[dsh-sidebar-plus] activation error', e)
  }
}

/**
 * @kewen/dsh-sidebar-plus GPU 合成层三栏壳层动效引擎（Left Sidebar + Center Card + Right Workbench）
 *
 * 核心物理与渲染管线不变量：
 * 1. 零逐帧主线程排版（Single-Layout Frame-0 Commit）：
 *    宿主默认对 AppFrame 过渡 `grid-template-columns`（0.3s）并伴随 `margin` / `max-width` / `padding-right` 过渡，
 *    导致每帧触发整棵对话 Markdown、ResizeObserver（ConversationWidthControls / observeControlRow / SessionInfo）
 *    与 Electron 拖拽区几何重算，300ms 内严重掉帧至 1~2 帧且右栏合成层与网格列宽脱节撕裂出黑缝。
 *    本模块将网格轨道与列宽在第 0 帧一次性到位（仅 1 次排版），全程由 GPU 合成层 `translate3d` / `opacity` / `clip-path` 驱动。
 * 2. 真实硬件输入与程序化双通道 `First` 采样：
 *    捕获阶段监听 `pointerdown` / `click` / `keydown` 采集变换中（含 WAAPI 半途打断）的实时屏幕几何；
 *    无输入事件（如 Agent 工具自动打开文件面板）时自动回退至稳态缓存几何，支持任意时刻丝滑反向接力。
 * 3. 微任务顺序与列宽预同步：
 *    在 MutationObserver 微任务中立即置位 `[data-dsh-sp-flight]` 冻结子层 CSS 过渡，再通过 `queueMicrotask`
 *    排在 `SessionInfo` 的 `flushSync(measure)` 之后提交测量，并预同步 `--dsh-conversation-column-width`，
 *    确保 `Last` 一次读准终态且使同帧后续 `ResizeObserver` 化为零开销空操作。
 */

import {
  cancelCompositorFlip,
  prefersReducedMotion,
  runCompositorFlip,
} from '@kewen/dsh-ui/motion'

export const FLIGHT_ATTR = 'data-dsh-sp-flight'
export const CARD_ATTR = 'data-dsh-sp-card'
export const FS_SETTLED_ATTR = 'data-dsh-sp-fs-settled'
export const FS_EXITING_ATTR = 'data-dsh-sp-fs-exiting'
export const FS_LEFT_EXPANDING_ATTR = 'data-dsh-sp-fs-left-exp'
export const LEFT_CLOSING_ATTR = 'data-dsh-sp-left-closing'
export const LEFT_EXPANDING_ATTR = 'data-dsh-sp-left-expanding'
export const RIGHT_OPENING_ATTR = 'data-dsh-sp-right-opening'
export const RIGHT_CLOSING_ATTR = 'data-dsh-sp-right-closing'
export const RIGHT_CLOSING_FS_ATTR = 'data-dsh-sp-right-closing-fs'

export const LEFT_DELTA_VAR = '--dsh-sp-left-delta'
export const LEFT_CLOSE_W_VAR = '--dsh-sp-left-close-w'
export const LAST_SIDEBAR_W_VAR = '--dsh-sp-last-sidebar-w'
export const RIGHT_DELTA_VAR = '--dsh-sp-right-delta'
export const SCROLL_PAD_L_VAR = '--dsh-sp-scroll-pad-l'
export const SCROLL_PAD_R_VAR = '--dsh-sp-scroll-pad-r'
export const CARD_BG_VAR = '--dsh-sp-card-bg'

const CONTENT_WIDTH_PREF_KEY = 'dsh.conversation.contentWidth'
const CONTENT_MIN_PX = 640
const CONTENT_EDGE_BUDGET_PX = 176

export const SHELL_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)'
export const DUR_LEFT_COLLAPSE = 280
export const DUR_LEFT_EXPAND = 320
export const DUR_RIGHT_OPEN = 340
export const DUR_RIGHT_CLOSE = 300
export const DUR_MODE_EXPAND = 340
export const DUR_MODE_RESTORE = 320

/**
 * 半途反向打断时按剩余行程比例自适应收敛时长（t ∝ √d，满行程保持 100% 基准时长）：
 * 消除短程折返仍跑满全程导致的拖沓感，同时保证同轮所有协同合成层共享完全一致的毫秒数。
 */
export function scaleFlightDuration(
  baseDuration: number,
  travelPx: number,
  fullSpanPx: number,
  minDuration = 160,
): number {
  if (!(fullSpanPx > 1) || !(travelPx >= 0)) return baseDuration
  const ratio = Math.min(1, Math.max(0, travelPx / fullSpanPx))
  if (ratio >= 0.96) return baseDuration
  const scaled = Math.round(baseDuration * (0.42 + 0.58 * Math.sqrt(ratio)))
  return Math.max(minDuration, Math.min(baseDuration, scaled))
}

export interface BoxRect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

export interface ShellAnchorsSnapshot {
  capturedAt: number
  leftWasClosing: boolean
  rightWasClosing: boolean
  fsWasExiting: boolean
  sidebarInnerOpacity: number
  sidebarRect: BoxRect | null
  centerRect: BoxRect | null
  rightColRect: BoxRect | null
  rightPanelRect: BoxRect | null
  headerTitleRect: BoxRect | null
  headerTabsRect: BoxRect | null
  headerActionsRect: BoxRect | null
  headerUtilsRect: BoxRect | null
  headerCornerRect: BoxRect | null
  chatFlowRect: BoxRect | null
  composerCardRect: BoxRect | null
  turnRailRect: BoxRect | null
  toBottomRect: BoxRect | null
  rightStripTabsRect: BoxRect | null
  rightPaneBodyRect: BoxRect | null
  infoPanelVisible: boolean
}

export interface ShellStateSnapshot {
  sidebarCollapsed: boolean
  sidebarDrawer: boolean
  rightCollapsed: boolean
  rightFullscreen: boolean
  sidebarWidth: number
  rightWidth: number
  viewportWidth: number
  activeSessionId: string | null
  globalPanel: boolean
  insetCard: boolean
}

function readRect(el: Element | null | undefined): BoxRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const r = el.getBoundingClientRect()
  if (!Number.isFinite(r.left) || !Number.isFinite(r.width)) return null
  return {
    left: r.left,
    right: r.right,
    top: r.top,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
  }
}

function isVisibleRect(r: BoxRect | null): r is BoxRect {
  return r !== null && r.width > 0.5 && r.height > 0.5
}

function centerX(r: BoxRect): number {
  return r.left + r.width * 0.5
}

/** 对齐 macOS @2x Retina 物理像素（0.5 CSS px 步进），消除 0.5px 描边交界处的 1 物理像素跳变 */
function roundPx(value: number): number {
  const half = Math.round(value * 2) / 2
  return Object.is(half, -0) ? 0 : half
}

function isHtmlEl(node: unknown): node is HTMLElement {
  return (
    typeof node === 'object'
    && node !== null
    && (node as Node).nodeType === 1
  )
}

export function findRightCol(frame: HTMLElement): HTMLElement | null {
  return frame.querySelector<HTMLElement>(':scope > [data-rightbar-col]') ?? null
}

export function findCenterCol(
  frame: HTMLElement,
  rightCol: HTMLElement | null = findRightCol(frame),
): HTMLElement | null {
  const prev = rightCol?.previousElementSibling
  return isHtmlEl(prev) ? prev : null
}

export function findSidebarCol(
  frame: HTMLElement,
  centerCol: HTMLElement | null = findCenterCol(frame),
): HTMLElement | null {
  let cur = centerCol?.previousElementSibling ?? null
  while (cur) {
    if (
      isHtmlEl(cur)
      && !cur.hasAttribute('data-sidebar-mask')
      && !cur.hasAttribute('data-shell-overlay')
    ) {
      return cur
    }
    cur = cur.previousElementSibling
  }
  const first = frame.firstElementChild
  if (
    isHtmlEl(first)
    && !first.hasAttribute('data-sidebar-mask')
    && !first.hasAttribute('data-shell-overlay')
    && !first.hasAttribute('data-rightbar-col')
    && first !== centerCol
  ) {
    return first
  }
  return null
}

function findActiveRightPanel(frame: HTMLElement): HTMLElement | null {
  return (
    frame.querySelector<HTMLElement>(
      '[data-sidebar-right-session]:not([hidden]) [data-sidebar-right-panel]',
    )
    ?? frame.querySelector<HTMLElement>('[data-sidebar-right-panel]')
    ?? null
  )
}

function findChatFlowTarget(centerCol: HTMLElement | null): HTMLElement | null {
  if (!centerCol) return null
  const scroller = centerCol.querySelector<HTMLElement>('[data-conversation-scroll]')
  if (scroller) {
    const chatFlow =
      scroller.querySelector<HTMLElement>('[data-chat-flow]')
      ?? scroller.querySelector<HTMLElement>('[class*="_column"]')
    if (chatFlow) return chatFlow
  }
  const content = centerCol.querySelector<HTMLElement>('[data-conversation-content]')
  if (content) {
    const hero = content.querySelector<HTMLElement>(
      '[class*="_heroShell"], [class*="_hero"]',
    )
    if (hero) return hero
  }
  const globalMain = centerCol.querySelector<HTMLElement>('[data-global-panel] > *')
  return globalMain ?? null
}

function findComposerCard(centerCol: HTMLElement | null): HTMLElement | null {
  if (!centerCol) return null
  return (
    centerCol.querySelector<HTMLElement>(
      '[data-composer-seat] [data-composer-card], [data-composer-seat] [class*="_card"]',
    ) ?? null
  )
}

function findComposerChildren(centerCol: HTMLElement | null): HTMLElement[] {
  if (!centerCol) return []
  const seat = centerCol.querySelector<HTMLElement>('[data-composer-seat]')
  if (!seat) return []
  return Array.from(seat.children).filter(isHtmlEl)
}

function findTurnRailNav(centerCol: HTMLElement | null): HTMLElement | null {
  if (!centerCol) return null
  return (
    centerCol.querySelector<HTMLElement>('[data-conversation-scroll] nav[class*="_frame"]') ?? null
  )
}

function findToBottomButton(centerCol: HTMLElement | null): HTMLElement | null {
  if (!centerCol) return null
  return (
    centerCol.querySelector<HTMLElement>('[data-conversation-scroll] button[class*="_toBottom"]')
    ?? null
  )
}

function findHeaderElements(centerCol: HTMLElement | null) {
  const header = centerCol?.querySelector<HTMLElement>('[data-window-drag]') ?? null
  if (!header) {
    return {
      title: null,
      tabs: null,
      actions: null,
      utils: null,
      corner: null,
    }
  }
  return {
    title: header.querySelector<HTMLElement>('[class*="_titleCluster"]') ?? null,
    tabs: header.querySelector<HTMLElement>('[class*="_viewTabs"]') ?? null,
    actions: header.querySelector<HTMLElement>('[class*="_headerActions"]') ?? null,
    utils: header.querySelector<HTMLElement>('[class*="_headerUtilities"]') ?? null,
    corner: header.querySelector<HTMLElement>('[class*="_headerCorner"]') ?? null,
  }
}

function findRightInnerTargets(panelEl: HTMLElement | null) {
  if (!panelEl) {
    return { stripTabs: null, addTabBtn: null, paneBody: null, isCenteredGuide: false }
  }
  const stripTabs =
    panelEl.querySelector<HTMLElement>('[data-dockkit-strip-tabs]') ?? null
  const nextSib = stripTabs?.nextElementSibling ?? null
  const addTabBtn =
    isHtmlEl(nextSib) && !nextSib.hasAttribute('data-dockkit-strip-fill')
      ? nextSib
      : null
  const innerChild =
    panelEl.querySelector<HTMLElement>(
      '[data-dockkit-pane-active] [data-sidebar-right-tab] > *, [data-dockkit-pane] [data-sidebar-right-tab] > *',
    ) ?? null
  const isCenteredGuide =
    Boolean(innerChild?.matches?.('[class*="_guide"]'))
    || Boolean(innerChild?.querySelector?.('[class*="_guide"]'))
  const dockPaneBody =
    panelEl.querySelector<HTMLElement>(
      '[data-dockkit-pane-active] > :not(:has([data-dockkit-strip])), [data-dockkit-pane] > :not(:has([data-dockkit-strip]))',
    ) ?? null
  const paneBody = isCenteredGuide ? innerChild : (dockPaneBody ?? innerChild)
  return { stripTabs, addTabBtn, paneBody, isCenteredGuide }
}

function findPinnedInfoPanel(doc: Document): HTMLElement | null {
  const panel = doc.querySelector<HTMLElement>('.hs-info-panel')
  if (!panel) return null
  if (panel.style.visibility === 'hidden') return null
  return panel
}

export function captureAnchors(
  frame: HTMLElement,
  doc: Document,
  now = Date.now(),
): ShellAnchorsSnapshot {
  const rightCol = findRightCol(frame)
  const centerCol = findCenterCol(frame, rightCol)
  const sidebarCol = findSidebarCol(frame, centerCol)
  const rightPanel = findActiveRightPanel(frame)
  const hdr = findHeaderElements(centerCol)
  const chatFlow = findChatFlowTarget(centerCol)
  const composerCard = findComposerCard(centerCol)
  const turnRail = findTurnRailNav(centerCol)
  const toBottomBtn = findToBottomButton(centerCol)
  const rightInner = findRightInnerTargets(rightPanel)
  const infoPanel = findPinnedInfoPanel(doc)
  const infoRect = readRect(infoPanel)
  let sidebarInnerOpacity = 1
  const innerRoot = sidebarCol?.firstElementChild
  if (isHtmlEl(innerRoot)) {
    try {
      const parsedOp = Number.parseFloat(
        doc.defaultView?.getComputedStyle?.(innerRoot)?.opacity ?? '1',
      )
      if (Number.isFinite(parsedOp)) {
        sidebarInnerOpacity = Math.min(1, Math.max(0, parsedOp))
      }
    } catch {
      sidebarInnerOpacity = 1
    }
  }

  return {
    capturedAt: now,
    leftWasClosing: Boolean(
      sidebarCol?.hasAttribute(LEFT_CLOSING_ATTR)
      || sidebarCol?.hasAttribute(LEFT_EXPANDING_ATTR),
    ),
    rightWasClosing: Boolean(
      rightCol?.hasAttribute(RIGHT_CLOSING_ATTR)
      || rightCol?.hasAttribute(RIGHT_OPENING_ATTR),
    ),
    fsWasExiting: frame.hasAttribute(FS_EXITING_ATTR),
    sidebarInnerOpacity,
    sidebarRect: readRect(sidebarCol),
    centerRect: readRect(centerCol),
    rightColRect: readRect(rightCol),
    rightPanelRect: readRect(rightPanel),
    headerTitleRect: readRect(hdr.title),
    headerTabsRect: readRect(hdr.tabs),
    headerActionsRect: readRect(hdr.actions),
    headerUtilsRect: readRect(hdr.utils),
    headerCornerRect: readRect(hdr.corner),
    chatFlowRect: readRect(chatFlow),
    composerCardRect: readRect(composerCard),
    turnRailRect: readRect(turnRail),
    toBottomRect: readRect(toBottomBtn),
    rightStripTabsRect: readRect(rightInner.stripTabs),
    rightPaneBodyRect: readRect(rightInner.paneBody),
    infoPanelVisible: isVisibleRect(infoRect),
  }
}

/**
 * 与宿主 `ConversationWidthControls` 同构预同步 `--dsh-conversation-column-width` 与 `--dsh-chat-user-width`：
 * 保证在第 0 帧测量 `Last` 时正文宽度已处于终态，且后续同帧 `ResizeObserver` 因属性值未变直接短路跳过二次重排。
 */
export function preSyncConversationColumnWidth(
  centerCol: HTMLElement | null,
  doc: Document,
): void {
  if (!centerCol) return
  const container = centerCol.querySelector<HTMLElement>('[data-conversation-content]')
  if (!container) return
  const target = container.parentElement ?? container
  const column = container.offsetWidth
  if (!(column > 0)) return

  target.style.setProperty('--dsh-conversation-column-width', `${column}px`)

  let preference: number | null = null
  try {
    const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null)
    const raw = win?.localStorage?.getItem(CONTENT_WIDTH_PREF_KEY) ?? null
    if (raw !== null) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0) preference = parsed
    }
  } catch {
    preference = null
  }

  if (preference !== null) {
    const max = Math.max(CONTENT_MIN_PX, column - CONTENT_EDGE_BUDGET_PX)
    const resolved = Math.min(Math.max(preference, CONTENT_MIN_PX), max)
    target.style.setProperty('--dsh-chat-user-width', `${resolved}px`)
  }
}

export class ShellMotionEngine {
  private readonly doc: Document
  private readonly onSettled?: () => void
  private readonly animatedEls = new Set<HTMLElement>()
  private activeFlights = 0
  private disposed = false

  constructor(doc: Document, onSettled?: () => void) {
    this.doc = doc
    this.onSettled = onSettled
  }

  get isFlying(): boolean {
    return this.activeFlights > 0
  }

  dispose(frame: HTMLElement | null): void {
    this.disposed = true
    this.cancelAll(frame)
    if (frame) {
      frame.removeAttribute(CARD_ATTR)
      frame.removeAttribute(FS_SETTLED_ATTR)
    }
  }

  syncRestingAttributes(frame: HTMLElement, state: ShellStateSnapshot): void {
    if (this.disposed) return
    if (state.insetCard) {
      if (!frame.hasAttribute(CARD_ATTR)) frame.setAttribute(CARD_ATTR, '')
    } else if (frame.hasAttribute(CARD_ATTR)) {
      frame.removeAttribute(CARD_ATTR)
    }

    if (!this.isFlying) {
      if (state.rightFullscreen && !state.rightCollapsed) {
        if (!frame.hasAttribute(FS_SETTLED_ATTR)) frame.setAttribute(FS_SETTLED_ATTR, '')
      } else if (frame.hasAttribute(FS_SETTLED_ATTR)) {
        frame.removeAttribute(FS_SETTLED_ATTR)
      }
    }
  }

  cancelAll(frame: HTMLElement | null): void {
    for (const el of Array.from(this.animatedEls)) {
      cancelCompositorFlip(el)
    }
    this.animatedEls.clear()
    this.activeFlights = 0

    if (!frame) return
    frame.removeAttribute(FLIGHT_ATTR)
    frame.removeAttribute(FS_EXITING_ATTR)
    frame.removeAttribute(FS_LEFT_EXPANDING_ATTR)

    const rightCol = findRightCol(frame)
    const centerCol = findCenterCol(frame, rightCol)
    const sidebarCol = findSidebarCol(frame, centerCol)
    const rightPanel = findActiveRightPanel(frame)

    this.cleanSidebarCol(sidebarCol)
    this.cleanCenterCol(centerCol)
    this.cleanRightCol(rightCol, rightPanel)
  }

  private cleanSidebarCol(sidebarCol: HTMLElement | null): void {
    if (!sidebarCol) return
    sidebarCol.removeAttribute(LEFT_CLOSING_ATTR)
    sidebarCol.removeAttribute(LEFT_EXPANDING_ATTR)
    sidebarCol.style.removeProperty('width')
    sidebarCol.style.removeProperty('z-index')
    sidebarCol.style.removeProperty(LEFT_CLOSE_W_VAR)
  }

  private cleanCenterCol(centerCol: HTMLElement | null): void {
    if (!centerCol) return
    centerCol.removeAttribute(LEFT_EXPANDING_ATTR)
    centerCol.removeAttribute(RIGHT_OPENING_ATTR)
    centerCol.style.removeProperty(LEFT_DELTA_VAR)
    centerCol.style.removeProperty(RIGHT_DELTA_VAR)
    centerCol.style.removeProperty(SCROLL_PAD_L_VAR)
    centerCol.style.removeProperty(SCROLL_PAD_R_VAR)
    centerCol.style.removeProperty(CARD_BG_VAR)
  }

  private resolveCardFill(frame: HTMLElement): string {
    try {
      const win = this.doc.defaultView
      const scrim = win?.getComputedStyle?.(frame)?.getPropertyValue?.('--hs-card-scrim')?.trim()
      if (scrim) {
        if (this.doc.documentElement?.hasAttribute('data-hs-wallpaper')) {
          return 'linear-gradient(var(--hs-card-scrim), var(--hs-card-scrim)), var(--hs-wall-solid, var(--dsw-specific-sidebar-fill))'
        }
        return scrim
      }
    } catch {
      /* ignore */
    }
    return 'var(--dsw-alias-bg-base)'
  }

  private cleanRightCol(
    rightCol: HTMLElement | null,
    rightPanel: HTMLElement | null,
  ): void {
    if (rightCol) {
      rightCol.removeAttribute(RIGHT_OPENING_ATTR)
      rightCol.removeAttribute(RIGHT_CLOSING_ATTR)
      rightCol.removeAttribute(RIGHT_CLOSING_FS_ATTR)
      rightCol.style.removeProperty('width')
      rightCol.style.removeProperty('z-index')
    }
    if (rightPanel && rightPanel.hasAttribute('data-dsh-sp-panel-lock')) {
      const prevW = rightPanel.getAttribute('data-dsh-sp-prev-w') ?? ''
      const prevMaxW = rightPanel.getAttribute('data-dsh-sp-prev-mw') ?? ''
      rightPanel.removeAttribute('data-dsh-sp-panel-lock')
      rightPanel.removeAttribute('data-dsh-sp-prev-w')
      rightPanel.removeAttribute('data-dsh-sp-prev-mw')
      if (prevW) rightPanel.style.width = prevW
      else rightPanel.style.removeProperty('width')
      if (prevMaxW) rightPanel.style.maxWidth = prevMaxW
      else rightPanel.style.removeProperty('max-width')
    }
  }

  private launch(
    frame: HTMLElement,
    el: HTMLElement | null | undefined,
    keyframes: Keyframe[],
    duration: number,
    onDone?: (cancelled: boolean) => void,
    easing = SHELL_EASING,
    reducedKeyframes?: Keyframe[],
  ): void {
    if (!el || this.disposed) {
      onDone?.(false)
      return
    }
    this.activeFlights += 1
    frame.setAttribute(FLIGHT_ATTR, '')
    this.animatedEls.add(el)

    let decremented = false
    const finish = (cancelled: boolean) => {
      if (decremented) return
      decremented = true
      this.animatedEls.delete(el)
      this.activeFlights = Math.max(0, this.activeFlights - 1)
      onDone?.(cancelled)
      if (this.activeFlights === 0 && !this.disposed) {
        frame.removeAttribute(FLIGHT_ATTR)
        if (!cancelled) {
          this.onSettled?.()
        }
      }
    }

    const handle = runCompositorFlip(el, {
      keyframes,
      duration,
      easing,
      reducedMotionKeyframes: reducedKeyframes,
      onFinish: finish,
    })
    if (!handle.active) {
      finish(false)
    }
  }

  /**
   * 执行离散布局切换的合成层 FLIP 编排（假定调用前已采集 `first` 并已取消上一轮未完飞行）。
   */
  runTransition(
    frame: HTMLElement,
    prev: ShellStateSnapshot,
    curr: ShellStateSnapshot,
    first: ShellAnchorsSnapshot,
    fallbackSidebarW: number,
    fallbackRightW: number,
  ): void {
    if (this.disposed) return

    this.syncRestingAttributes(frame, curr)

    if (
      prefersReducedMotion(this.doc)
      || Boolean(this.doc.documentElement?.hasAttribute('data-dsh-reduce-motion'))
    ) {
      this.syncRestingAttributes(frame, curr)
      return
    }

    // 切换会话或切换全局主面板导致的右栏显隐属于上下文瞬切，直接一步到位不播侧滑残影
    const sessionSwitched =
      prev.activeSessionId !== null
      && curr.activeSessionId !== null
      && prev.activeSessionId !== curr.activeSessionId
    const panelSwitched = prev.globalPanel !== curr.globalPanel

    const rightCol = findRightCol(frame)
    const centerCol = findCenterCol(frame, rightCol)
    const sidebarCol = findSidebarCol(frame, centerCol)
    const rightPanel = findActiveRightPanel(frame)

    preSyncConversationColumnWidth(centerCol, this.doc)

    const gap = curr.insetCard ? 6 : 0
    const cardSep = curr.insetCard ? 0.5 : 0

    // =========================================================================
    // 场景 A：全屏工作台期间按 ⌘B / 点左上角切换左侧栏（态 2 <-> 态 3）
    // =========================================================================
    if (
      !curr.rightCollapsed
      && prev.rightFullscreen
      && curr.rightFullscreen
      && prev.sidebarCollapsed !== curr.sidebarCollapsed
      && !curr.sidebarDrawer
      && sidebarCol
    ) {
      frame.setAttribute(FS_SETTLED_ATTR, '')
      let fsLeftDur = DUR_LEFT_COLLAPSE
      if (curr.sidebarCollapsed) {
        const sw = Math.max(180, Math.round(prev.sidebarWidth || fallbackSidebarW))
        const liveRight = isVisibleRect(first.sidebarRect) ? first.sidebarRect.right : sw
        const startTx = Math.min(0, roundPx(liveRight - sw))
        fsLeftDur = scaleFlightDuration(DUR_LEFT_COLLAPSE, Math.abs(-sw - startTx), sw)
        sidebarCol.setAttribute(LEFT_CLOSING_ATTR, '')
        sidebarCol.style.width = `${sw}px`
        sidebarCol.style.setProperty(LEFT_CLOSE_W_VAR, `${sw}px`)
        sidebarCol.style.zIndex = '42'
        this.launch(
          frame,
          sidebarCol,
          [
            { transform: `translate3d(${startTx}px, 0, 0)` },
            { transform: `translate3d(${-sw}px, 0, 0)` },
          ],
          fsLeftDur,
          () => this.cleanSidebarCol(sidebarCol),
        )
      } else {
        const sw = Math.max(180, Math.round(curr.sidebarWidth || fallbackSidebarW))
        const liveRight =
          first.leftWasClosing && isVisibleRect(first.sidebarRect)
            ? first.sidebarRect.right
            : 0
        const startTx = Math.min(0, roundPx(liveRight - sw))
        fsLeftDur = scaleFlightDuration(DUR_LEFT_EXPAND, Math.abs(startTx), sw)
        frame.setAttribute(FS_LEFT_EXPANDING_ATTR, '')
        sidebarCol.setAttribute(LEFT_EXPANDING_ATTR, '')
        sidebarCol.style.zIndex = '42'
        this.launch(
          frame,
          sidebarCol,
          [
            { transform: `translate3d(${startTx}px, 0, 0)` },
            { transform: 'translate3d(0px, 0, 0)' },
          ],
          fsLeftDur,
          () => {
            frame.removeAttribute(FS_LEFT_EXPANDING_ATTR)
            this.cleanSidebarCol(sidebarCol)
          },
        )
        const innerRoot = sidebarCol.firstElementChild
        if (isHtmlEl(innerRoot)) {
          const startOpacity = first.leftWasClosing
            ? Number(first.sidebarInnerOpacity.toFixed(3))
            : 0.84
          this.launch(
            frame,
            innerRoot,
            [{ opacity: startOpacity }, { opacity: 1 }],
            fsLeftDur,
          )
        }
      }
      this.flipRightPanelInners(frame, rightPanel, first, fsLeftDur)
      this.animateLeadingSeat(frame, curr.sidebarCollapsed, fsLeftDur)
      return
    }

    if (sessionSwitched || panelSwitched) {
      if (curr.sidebarCollapsed === prev.sidebarCollapsed) {
        this.syncRestingAttributes(frame, curr)
        return
      }
    }

    // =========================================================================
    // 场景 B：右侧工作台三态宽度切换（态 1 分栏 <-> 态 2/3 全屏，且开合未变）
    // 整张工作台面板以纯 translate3d 物理滑移推进/收拢，顶栏右侧动作簇反向补偿钉住右上角，零文字腰斩、零黑幕布
    // =========================================================================
    if (
      !prev.rightCollapsed
      && !curr.rightCollapsed
      && prev.rightFullscreen !== curr.rightFullscreen
      && !sessionSwitched
    ) {
      const winW = curr.viewportWidth || this.doc.defaultView?.innerWidth || 1440
      const activeLeftW = curr.sidebarCollapsed ? 0 : curr.sidebarWidth
      if (curr.rightFullscreen) {
        // 态 1 -> 态 2/3：保持底层 _centerCol 可见直至落定，整张全屏面板从分栏左界滑至左侧栏右缘
        frame.removeAttribute(FS_SETTLED_ATTR)
        const prevVisibleLeft =
          first.fsWasExiting && isVisibleRect(first.rightPanelRect)
            ? first.rightPanelRect.left
            : isVisibleRect(first.rightColRect) && first.rightColRect.width > 4
              ? first.rightColRect.left
              : isVisibleRect(first.rightPanelRect)
                ? first.rightPanelRect.left + gap
                : winW - Math.max(240, prev.rightWidth || fallbackRightW)
        const deltaX = Math.max(0, roundPx(prevVisibleLeft - activeLeftW))
        const fullSpan = Math.max(
          1,
          winW - activeLeftW - Math.max(240, prev.rightWidth || fallbackRightW),
        )
        const modeDur = scaleFlightDuration(DUR_MODE_EXPAND, deltaX, fullSpan)
        const ratio = Math.min(1, Math.max(0, deltaX / fullSpan))

        if (rightPanel && deltaX > 4) {
          const stripChrome = rightPanel.querySelector<HTMLElement>('[data-dockkit-strip-chrome]')
          this.launch(
            frame,
            rightPanel,
            [
              { transform: `translate3d(${deltaX}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            modeDur,
            (cancelled) => {
              if (!cancelled && !this.disposed && frame.hasAttribute('data-rightbar-fullscreen')) {
                frame.setAttribute(FS_SETTLED_ATTR, '')
              }
            },
          )
          if (stripChrome) {
            this.launch(
              frame,
              stripChrome,
              [
                { transform: `translate3d(${-deltaX}px, 0, 0)` },
                { transform: 'translate3d(0px, 0, 0)' },
              ],
              modeDur,
            )
          }
          this.parallaxCenterUnderFullscreen(
            frame,
            centerCol,
            roundPx(-40 * (1 - ratio)),
            -40,
            modeDur,
          )
        } else {
          frame.setAttribute(FS_SETTLED_ATTR, '')
        }
      } else {
        // 态 2/3 -> 态 1：锁定工作台为全屏宽度并以纯 translate3d 向右收拢至分栏轨道，自然揭开底层对话区
        frame.removeAttribute(FS_SETTLED_ATTR)
        const lastRightColRect = readRect(rightCol)
        const startLeft = isVisibleRect(first.rightPanelRect)
          ? Math.max(activeLeftW, roundPx(first.rightPanelRect.left))
          : activeLeftW
        const rw = Math.max(240, Math.round(curr.rightWidth || fallbackRightW))
        const splitLeft =
          isVisibleRect(lastRightColRect) && lastRightColRect.width > 4
            ? roundPx(lastRightColRect.left)
            : Math.max(startLeft, Math.round(winW - rw))
        const colRight =
          isVisibleRect(lastRightColRect) && lastRightColRect.width > 4
            ? roundPx(lastRightColRect.right)
            : winW - gap
        const deltaX = Math.max(0, roundPx(splitLeft - startLeft))
        const lockedW = Math.max(240, Math.round(colRight - startLeft))
        const fullSpan = Math.max(1, splitLeft - activeLeftW)
        const modeDur = scaleFlightDuration(DUR_MODE_RESTORE, deltaX, fullSpan)
        const ratio = Math.min(1, Math.max(0, deltaX / fullSpan))

        if (rightCol && rightPanel && deltaX > 4) {
          const stripChrome = rightPanel.querySelector<HTMLElement>('[data-dockkit-strip-chrome]')
          frame.setAttribute(FS_EXITING_ATTR, '')
          rightCol.style.width = `${lockedW}px`
          this.lockPanelWidth(rightPanel, `${lockedW}px`, `${lockedW}px`)
          this.launch(
            frame,
            rightPanel,
            [
              { transform: 'translate3d(0px, 0, 0)' },
              { transform: `translate3d(${deltaX}px, 0, 0)` },
            ],
            modeDur,
            () => {
              frame.removeAttribute(FS_EXITING_ATTR)
              this.cleanRightCol(rightCol, rightPanel)
            },
          )
          if (stripChrome) {
            this.launch(
              frame,
              stripChrome,
              [
                { transform: 'translate3d(0px, 0, 0)' },
                { transform: `translate3d(${-deltaX}px, 0, 0)` },
              ],
              modeDur,
            )
          }
          this.parallaxCenterUnderFullscreen(
            frame,
            centerCol,
            roundPx(-40 * ratio),
            0,
            modeDur,
          )
        } else {
          frame.removeAttribute(FS_EXITING_ATTR)
        }
      }
      return
    }

    let centerDuration = DUR_LEFT_EXPAND
    let shouldFlipCenter = false

    // =========================================================================
    // 场景 C：左侧栏展开 / 收起（常规非全屏态）
    // =========================================================================
    if (
      prev.sidebarCollapsed !== curr.sidebarCollapsed
      && !curr.sidebarDrawer
      && !prev.sidebarDrawer
      && sidebarCol
    ) {
      const lastCenterRect = readRect(centerCol)
      if (curr.sidebarCollapsed) {
        // 收起左侧栏：280px -> 0px
        const sw = Math.max(180, Math.round(prev.sidebarWidth || fallbackSidebarW))
        const startBorderX = isVisibleRect(first.sidebarRect)
          ? first.sidebarRect.right + cardSep
          : (first.centerRect?.left ?? sw + cardSep)
        const endBorderX = lastCenterRect?.left ?? gap
        const startTx = roundPx(startBorderX - (sw + cardSep))
        const endTx = roundPx(endBorderX - (sw + cardSep))
        const fullSpan = Math.max(1, sw - gap + cardSep)
        const leftDur = scaleFlightDuration(
          DUR_LEFT_COLLAPSE,
          Math.abs(endTx - startTx),
          fullSpan,
        )

        sidebarCol.setAttribute(LEFT_CLOSING_ATTR, '')
        sidebarCol.style.width = `${sw}px`
        sidebarCol.style.setProperty(LEFT_CLOSE_W_VAR, `${sw}px`)
        this.launch(
          frame,
          sidebarCol,
          [
            { transform: `translate3d(${startTx}px, 0, 0)` },
            { transform: `translate3d(${endTx}px, 0, 0)` },
          ],
          leftDur,
          () => this.cleanSidebarCol(sidebarCol),
        )
        const innerRoot = sidebarCol.firstElementChild
        if (isHtmlEl(innerRoot)) {
          const startOp = first.leftWasClosing
            ? Number(first.sidebarInnerOpacity.toFixed(3))
            : 1
          this.launch(
            frame,
            innerRoot,
            [
              { opacity: startOp, offset: 0, easing: 'linear' },
              { opacity: startOp, offset: 0.35, easing: 'ease-out' },
              { opacity: 0, offset: 1 },
            ],
            leftDur,
            undefined,
            'linear',
          )
        }
        this.animateLeadingSeat(frame, true, leftDur)
        centerDuration = leftDur
        shouldFlipCenter = true
      } else {
        // 展开左侧栏：0px -> 280px
        const sw = Math.max(180, Math.round(curr.sidebarWidth || fallbackSidebarW))
        const startBorderX =
          first.leftWasClosing && isVisibleRect(first.sidebarRect)
            ? first.sidebarRect.right + cardSep
            : (first.centerRect?.left ?? gap)
        const endBorderX = lastCenterRect?.left ?? sw + cardSep
        const deltaL = Math.max(0, roundPx(endBorderX - startBorderX))
        const fullSpan = Math.max(1, sw - gap + cardSep)
        const leftDur = scaleFlightDuration(DUR_LEFT_EXPAND, deltaL, fullSpan)

        if (deltaL > 2) {
          sidebarCol.setAttribute(LEFT_EXPANDING_ATTR, '')
          if (centerCol) {
            const scroller = centerCol.querySelector<HTMLElement>('[data-conversation-scroll]')
            let basePadL = 0
            if (scroller) {
              try {
                basePadL =
                  Number.parseFloat(
                    this.doc.defaultView?.getComputedStyle?.(scroller)?.paddingLeft || '0',
                  ) || 0
              } catch {
                basePadL = 0
              }
            }
            centerCol.setAttribute(LEFT_EXPANDING_ATTR, '')
            centerCol.style.setProperty(LEFT_DELTA_VAR, `${deltaL}px`)
            centerCol.style.setProperty(SCROLL_PAD_L_VAR, `${roundPx(basePadL)}px`)
            centerCol.style.setProperty(CARD_BG_VAR, this.resolveCardFill(frame))
          }
          this.launch(
            frame,
            sidebarCol,
            [
              { transform: `translate3d(${-deltaL}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            leftDur,
            () => {
              this.cleanSidebarCol(sidebarCol)
              if (centerCol) {
                centerCol.removeAttribute(LEFT_EXPANDING_ATTR)
                centerCol.style.removeProperty(LEFT_DELTA_VAR)
                centerCol.style.removeProperty(SCROLL_PAD_L_VAR)
                centerCol.style.removeProperty(CARD_BG_VAR)
              }
            },
          )
          const innerRoot = sidebarCol.firstElementChild
          if (isHtmlEl(innerRoot)) {
            const startOpacity = first.leftWasClosing
              ? Number(first.sidebarInnerOpacity.toFixed(3))
              : 0.84
            this.launch(
              frame,
              innerRoot,
              [{ opacity: startOpacity }, { opacity: 1 }],
              leftDur,
            )
          }
        }
        centerDuration = leftDur
        shouldFlipCenter = true
      }
    }

    // =========================================================================
    // 场景 D：右侧工作台打开 / 关闭（含分栏态与直接全屏态）
    // =========================================================================
    if (prev.rightCollapsed !== curr.rightCollapsed && !sessionSwitched) {
      const winW = curr.viewportWidth || this.doc.defaultView?.innerWidth || 1440
      if (!curr.rightCollapsed) {
        // 打开右侧工作台
        if (curr.rightFullscreen) {
          frame.removeAttribute(FS_SETTLED_ATTR)
          const activeLeftW = curr.sidebarCollapsed ? 0 : curr.sidebarWidth
          const targetW = Math.max(240, Math.round(winW - activeLeftW))
          const startTx =
            first.rightWasClosing && isVisibleRect(first.rightPanelRect)
              ? Math.max(0, Math.round(first.rightPanelRect.left - activeLeftW))
              : targetW
          const rightDur = scaleFlightDuration(DUR_RIGHT_OPEN, startTx, targetW)
          const ratio = Math.min(1, Math.max(0, startTx / targetW))
          if (rightPanel) {
            this.launch(
              frame,
              rightPanel,
              [
                { transform: `translate3d(${startTx}px, 0, 0)` },
                { transform: 'translate3d(0px, 0, 0)' },
              ],
              rightDur,
              (cancelled) => {
                if (!cancelled && !this.disposed && frame.hasAttribute('data-rightbar-fullscreen')) {
                  frame.setAttribute(FS_SETTLED_ATTR, '')
                }
              },
            )
            this.parallaxCenterUnderFullscreen(
              frame,
              centerCol,
              roundPx(-40 * (1 - ratio)),
              -40,
              rightDur,
            )
          }
        } else if (rightCol && rightPanel) {
          const rw = Math.max(240, Math.round(curr.rightWidth || fallbackRightW))
          const rightBoxW = Math.max(180, rw - gap)
          const lastRightColRect = readRect(rightCol)
          const lastPanelRect = readRect(rightPanel)
          const colRight = lastRightColRect?.right ?? winW - gap
          const panelRestLeft = lastPanelRect?.left ?? colRight - rw
          const wasVisibleMidFlight =
            first.rightWasClosing
            && isVisibleRect(first.rightPanelRect)
            && first.rightPanelRect.left < colRight - 1
          const startTx = wasVisibleMidFlight
            ? Math.max(0, Math.min(rw, Math.round(first.rightPanelRect!.left - panelRestLeft)))
            : Math.max(rightBoxW, Math.round(colRight - panelRestLeft))
          const rightDur = scaleFlightDuration(DUR_RIGHT_OPEN, startTx, rightBoxW)

          rightCol.setAttribute(RIGHT_OPENING_ATTR, '')
          if (centerCol) {
            const scroller = centerCol.querySelector<HTMLElement>('[data-conversation-scroll]')
            let basePadR = 0
            if (scroller) {
              try {
                basePadR =
                  Number.parseFloat(
                    this.doc.defaultView?.getComputedStyle?.(scroller)?.paddingRight || '0',
                  ) || 0
              } catch {
                basePadR = 0
              }
            }
            centerCol.setAttribute(RIGHT_OPENING_ATTR, '')
            centerCol.style.setProperty(RIGHT_DELTA_VAR, `${rightBoxW}px`)
            centerCol.style.setProperty(SCROLL_PAD_R_VAR, `${roundPx(basePadR)}px`)
            centerCol.style.setProperty(CARD_BG_VAR, this.resolveCardFill(frame))
          }
          this.launch(
            frame,
            rightPanel,
            [
              { transform: `translate3d(${startTx}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            rightDur,
            () => {
              rightCol.removeAttribute(RIGHT_OPENING_ATTR)
              if (centerCol) {
                centerCol.removeAttribute(RIGHT_OPENING_ATTR)
                centerCol.style.removeProperty(RIGHT_DELTA_VAR)
                centerCol.style.removeProperty(SCROLL_PAD_R_VAR)
                centerCol.style.removeProperty(CARD_BG_VAR)
              }
            },
          )
          centerDuration = shouldFlipCenter ? Math.max(centerDuration, rightDur) : rightDur
          shouldFlipCenter = true
        }
      } else {
        // 关闭右侧工作台
        frame.removeAttribute(FS_SETTLED_ATTR)
        if (prev.rightFullscreen && rightCol && rightPanel) {
          const activeLeftW = curr.sidebarCollapsed ? 0 : curr.sidebarWidth
          const fsW = Math.max(240, Math.round(winW - activeLeftW))
          const livePanelLeft = isVisibleRect(first.rightPanelRect)
            ? first.rightPanelRect.left
            : activeLeftW
          const startTx = Math.max(0, Math.round(livePanelLeft - activeLeftW))
          const rightDur = scaleFlightDuration(
            DUR_RIGHT_CLOSE,
            Math.max(0, fsW + 2 - startTx),
            fsW + 2,
          )
          const ratio = Math.min(1, Math.max(0, (fsW + 2 - startTx) / (fsW + 2)))

          rightCol.setAttribute(RIGHT_CLOSING_ATTR, '')
          rightCol.setAttribute(RIGHT_CLOSING_FS_ATTR, '')
          rightCol.style.width = `${fsW}px`
          this.lockPanelWidth(rightPanel, `${fsW}px`, `${fsW}px`)
          this.launch(
            frame,
            rightPanel,
            [
              { transform: `translate3d(${startTx}px, 0, 0)` },
              { transform: `translate3d(${fsW + 2}px, 0, 0)` },
            ],
            rightDur,
            () => this.cleanRightCol(rightCol, rightPanel),
          )
          this.parallaxCenterUnderFullscreen(
            frame,
            centerCol,
            roundPx(-40 * ratio),
            0,
            rightDur,
          )
        } else if (rightCol && rightPanel) {
          const rw = Math.max(240, Math.round(prev.rightWidth || fallbackRightW))
          const rightBoxW = Math.max(180, rw - gap)

          rightCol.setAttribute(RIGHT_CLOSING_ATTR, '')
          rightCol.style.width = `${rightBoxW}px`
          this.lockPanelWidth(rightPanel, `${rw}px`)

          const closeColRect = readRect(rightCol)
          const basePanelRect = readRect(rightPanel)
          const colRight = closeColRect?.right ?? winW - gap
          const panelBaseLeft = basePanelRect?.left ?? colRight - rw
          const startTx = isVisibleRect(first.rightPanelRect)
            ? Math.max(0, Math.min(rw, Math.round(first.rightPanelRect.left - panelBaseLeft)))
            : 0
          const endTx = Math.max(rw, Math.ceil(colRight - panelBaseLeft)) + 2
          const rightDur = scaleFlightDuration(
            DUR_RIGHT_CLOSE,
            Math.max(0, endTx - startTx),
            endTx,
          )

          this.launch(
            frame,
            rightPanel,
            [
              { transform: `translate3d(${startTx}px, 0, 0)` },
              { transform: `translate3d(${endTx}px, 0, 0)` },
            ],
            rightDur,
            () => this.cleanRightCol(rightCol, rightPanel),
          )
          centerDuration = shouldFlipCenter ? Math.max(centerDuration, rightDur) : rightDur
          shouldFlipCenter = true
        }
      }
    }

    if (shouldFlipCenter && centerCol) {
      this.flipCenterSubtrees(frame, centerCol, first, centerDuration)
    }
  }

  private lockPanelWidth(panel: HTMLElement, width: string, maxWidth?: string): void {
    if (!panel.hasAttribute('data-dsh-sp-panel-lock')) {
      panel.setAttribute('data-dsh-sp-panel-lock', '')
      panel.setAttribute('data-dsh-sp-prev-w', panel.style.width || '')
      panel.setAttribute('data-dsh-sp-prev-mw', panel.style.maxWidth || '')
    }
    panel.style.width = width
    if (maxWidth !== undefined) {
      panel.style.maxWidth = maxWidth
    }
  }

  private animateLeadingSeat(
    frame: HTMLElement,
    appearing: boolean,
    duration = DUR_LEFT_COLLAPSE,
  ): void {
    if (!appearing) return
    const leading = frame.querySelector<HTMLElement>(':scope > [data-shell-leading]')
    if (!leading) return
    this.launch(
      frame,
      leading,
      [
        { opacity: 0, transform: 'translate3d(-8px, 0, 0)' },
        { opacity: 1, transform: 'translate3d(0px, 0, 0)' },
      ],
      duration,
    )
  }

  private parallaxCenterUnderFullscreen(
    frame: HTMLElement,
    centerCol: HTMLElement | null,
    fromX: number,
    toX: number,
    duration: number,
  ): void {
    if (!centerCol) return
    const chatFlow = findChatFlowTarget(centerCol)
    if (chatFlow) {
      this.launch(
        frame,
        chatFlow,
        [
          { transform: `translate3d(${fromX}px, 0, 0)` },
          { transform: `translate3d(${toX}px, 0, 0)` },
        ],
        duration,
      )
    }
    for (const child of findComposerChildren(centerCol)) {
      this.launch(
        frame,
        child,
        [
          { transform: `translate3d(${fromX}px, 0, 0)` },
          { transform: `translate3d(${toX}px, 0, 0)` },
        ],
        duration,
      )
    }
  }

  private flipRightPanelInners(
    frame: HTMLElement,
    rightPanel: HTMLElement | null,
    first: ShellAnchorsSnapshot,
    duration: number,
  ): void {
    const { stripTabs, addTabBtn, paneBody, isCenteredGuide } = findRightInnerTargets(rightPanel)
    if (stripTabs && isVisibleRect(first.rightStripTabsRect)) {
      const last = readRect(stripTabs)
      if (isVisibleRect(last)) {
        const dx = roundPx(first.rightStripTabsRect.left - last.left)
        if (Math.abs(dx) > 1.5) {
          this.launch(
            frame,
            stripTabs,
            [
              { transform: `translate3d(${dx}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            duration,
          )
          if (addTabBtn) {
            this.launch(
              frame,
              addTabBtn,
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: 'translate3d(0px, 0, 0)' },
              ],
              duration,
            )
          }
        }
      }
    }
    if (paneBody && isVisibleRect(first.rightPaneBodyRect)) {
      const last = readRect(paneBody)
      if (isVisibleRect(last)) {
        const dx = isCenteredGuide
          ? roundPx(centerX(first.rightPaneBodyRect) - centerX(last))
          : roundPx(first.rightPaneBodyRect.left - last.left)
        if (Math.abs(dx) > 1.5) {
          this.launch(
            frame,
            paneBody,
            [
              { transform: `translate3d(${dx}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            duration,
          )
        }
      }
    }
  }

  private flipCenterSubtrees(
    frame: HTMLElement,
    centerCol: HTMLElement,
    first: ShellAnchorsSnapshot,
    duration: number,
  ): void {
    const hdr = findHeaderElements(centerCol)
    this.flipElementLeft(frame, hdr.title, first.headerTitleRect, duration)
    this.flipElementLeft(frame, hdr.tabs, first.headerTabsRect, duration)
    this.flipElementLeft(frame, hdr.actions, first.headerActionsRect, duration)
    this.flipElementLeft(frame, hdr.utils, first.headerUtilsRect, duration)

    if (hdr.corner) {
      const lastCorner = readRect(hdr.corner)
      if (isVisibleRect(lastCorner)) {
        if (isVisibleRect(first.headerCornerRect)) {
          this.flipElementLeft(frame, hdr.corner, first.headerCornerRect, duration)
        } else {
          this.launch(
            frame,
            hdr.corner,
            [
              { opacity: 0, transform: 'translate3d(8px, 0, 0)' },
              { opacity: 1, transform: 'translate3d(0px, 0, 0)' },
            ],
            duration,
          )
        }
      }
    }

    const chatFlow = findChatFlowTarget(centerCol)
    if (chatFlow && isVisibleRect(first.chatFlowRect)) {
      const lastChat = readRect(chatFlow)
      if (isVisibleRect(lastChat)) {
        const sameWidth = Math.abs(first.chatFlowRect.width - lastChat.width) <= 2
        const dx = sameWidth
          ? roundPx(centerX(first.chatFlowRect) - centerX(lastChat))
          : roundPx(first.chatFlowRect.left - lastChat.left)
        if (Math.abs(dx) > 1.5) {
          this.launch(
            frame,
            chatFlow,
            [
              { transform: `translate3d(${dx}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            duration,
          )
        }
      }
    }

    const composerCard = findComposerCard(centerCol)
    const composerChildren = findComposerChildren(centerCol)
    if (composerCard && composerChildren.length > 0 && isVisibleRect(first.composerCardRect)) {
      const lastCard = readRect(composerCard)
      if (isVisibleRect(lastCard)) {
        const sameWidth = Math.abs(first.composerCardRect.width - lastCard.width) <= 2
        const dx = sameWidth
          ? roundPx(centerX(first.composerCardRect) - centerX(lastCard))
          : roundPx(first.composerCardRect.left - lastCard.left)
        if (Math.abs(dx) > 1.5) {
          for (const child of composerChildren) {
            this.launch(
              frame,
              child,
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: 'translate3d(0px, 0, 0)' },
              ],
              duration,
            )
          }
        }
      }
    }

    // 轮次导航导轨（TurnNavigator）：动画其无 transform 的外层 .slot，避免覆盖 nav 自身的 translateY(-50%)
    const turnRail = findTurnRailNav(centerCol)
    const railTarget = isHtmlEl(turnRail?.parentElement) ? turnRail.parentElement : turnRail
    if (turnRail && railTarget) {
      const lastRail = readRect(turnRail)
      if (isVisibleRect(lastRail)) {
        if (isVisibleRect(first.turnRailRect)) {
          const dx = roundPx(first.turnRailRect.left - lastRail.left)
          if (Math.abs(dx) > 1.5) {
            this.launch(
              frame,
              railTarget,
              [
                { transform: `translate3d(${dx}px, 0, 0)` },
                { transform: 'translate3d(0px, 0, 0)' },
              ],
              duration,
            )
          }
        } else {
          this.launch(
            frame,
            railTarget,
            [
              { opacity: 0, transform: 'translate3d(-8px, 0, 0)', offset: 0, easing: 'linear' },
              {
                opacity: 0,
                transform: 'translate3d(-8px, 0, 0)',
                offset: 0.35,
                easing: SHELL_EASING,
              },
              { opacity: 1, transform: 'translate3d(0px, 0, 0)', offset: 1 },
            ],
            duration,
            undefined,
            'linear',
          )
        }
      }
    }

    // 悬浮「回到底部」按钮跟随正文右界同步滑行
    const toBottomBtn = findToBottomButton(centerCol)
    if (toBottomBtn && isVisibleRect(first.toBottomRect)) {
      const lastBtn = readRect(toBottomBtn)
      if (isVisibleRect(lastBtn)) {
        const dx = roundPx(first.toBottomRect.left - lastBtn.left)
        if (Math.abs(dx) > 1.5) {
          this.launch(
            frame,
            toBottomBtn,
            [
              { transform: `translate3d(${dx}px, 0, 0)` },
              { transform: 'translate3d(0px, 0, 0)' },
            ],
            duration,
          )
        }
      }
    }

    // 若关闭右栏时常驻「对话信息」面板（.hs-info-panel）恢复现身，令其在右栏让出右半屏后轻盈淡入，零重影叠字
    const infoPanel = findPinnedInfoPanel(this.doc)
    const infoRect = readRect(infoPanel)
    if (infoPanel && isVisibleRect(infoRect) && !first.infoPanelVisible) {
      this.launch(
        frame,
        infoPanel,
        [
          { opacity: 0, transform: 'translate3d(16px, 0, 0)', offset: 0, easing: 'linear' },
          { opacity: 0, transform: 'translate3d(12px, 0, 0)', offset: 0.32, easing: SHELL_EASING },
          { opacity: 1, transform: 'translate3d(0px, 0, 0)', offset: 1 },
        ],
        duration,
        undefined,
        'linear',
      )
    }
  }

  private flipElementLeft(
    frame: HTMLElement,
    el: HTMLElement | null,
    firstRect: BoxRect | null,
    duration: number,
  ): void {
    if (!el || !isVisibleRect(firstRect)) return
    const lastRect = readRect(el)
    if (!isVisibleRect(lastRect)) return
    const dx = roundPx(firstRect.left - lastRect.left)
    if (Math.abs(dx) <= 1.5) return
    this.launch(
      frame,
      el,
      [
        { transform: `translate3d(${dx}px, 0, 0)` },
        { transform: 'translate3d(0px, 0, 0)' },
      ],
      duration,
    )
  }
}

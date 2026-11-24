import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { beginGlobalDrag } from '@kewen/dsh-ui/host-bridge'
import {
  apply,
  CARD_ATTR,
  COMPOSITOR_ATTR,
  FLIGHT_ATTR,
  FS_EXITING_ATTR,
  FS_SETTLED_ATTR,
  inject,
  injectSidebarPlusStyles,
  LEFT_CLOSING_ATTR,
  LEFT_EXPANDING_ATTR,
  parseRightbarColumn,
  parseSidebarColumn,
  RIGHT_CLOSING_ATTR,
  RIGHT_OPENING_ATTR,
  scaleFlightDuration,
  SHELL_EASING,
  SIDEBAR_PLUS_CSS,
  SidebarWidthSync,
  STYLE_ID,
  WIDTH_VAR,
} from '../src/client/index.ts'

const require = createRequire(import.meta.url)
interface JsdomInstance {
  window: Window & typeof globalThis & { close(): void }
}
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string) => JsdomInstance
}

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')

interface FakeAnimRecord {
  el: HTMLElement
  keyframes: Keyframe[]
  options: KeyframeAnimationOptions
  cancelled: boolean
  finished: boolean
  finish(): void
  cancel(): void
}

function installMockWaapi(win: Window & typeof globalThis) {
  const records: FakeAnimRecord[] = []
  let liveShiftByEl = new WeakMap<HTMLElement, number>()

  ;(win.HTMLElement.prototype as unknown as { animate: unknown }).animate = function (
    this: HTMLElement,
    keyframes: Keyframe[],
    options: KeyframeAnimationOptions,
  ) {
    const firstTx =
      typeof keyframes[0]?.transform === 'string'
        ? Number(/translate3d\(\s*(-?\d+(?:\.\d+)?)px/.exec(keyframes[0].transform)?.[1] ?? 0)
        : 0
    liveShiftByEl.set(this, firstTx)

    const anim: FakeAnimRecord & {
      onfinish: (() => void) | null
      oncancel: (() => void) | null
    } = {
      el: this,
      keyframes,
      options,
      cancelled: false,
      finished: false,
      onfinish: null,
      oncancel: null,
      finish() {
        if (this.finished || this.cancelled) return
        this.finished = true
        liveShiftByEl.delete(this.el)
        this.onfinish?.()
      },
      cancel() {
        if (this.cancelled) return
        this.cancelled = true
        liveShiftByEl.delete(this.el)
        this.oncancel?.()
      },
    }
    records.push(anim)
    return anim
  }

  return {
    records,
    setLiveShift(el: HTMLElement, dx: number) {
      liveShiftByEl.set(el, dx)
    },
    getLiveShift(el: HTMLElement): number {
      return liveShiftByEl.get(el) ?? 0
    },
    finishAll() {
      for (const r of [...records]) {
        if (!r.finished && !r.cancelled) r.finish()
      }
    },
  }
}

function withDom<T>(
  html: string,
  fn: (win: JsdomInstance['window'], doc: Document) => Promise<T> | T,
): Promise<T> {
  const dom = new JSDOM(html)
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevMO = globalThis.MutationObserver
  const prevHE = globalThis.HTMLElement
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
    HTMLElement: dom.window.HTMLElement,
  })
  return Promise.resolve()
    .then(() => fn(dom.window, dom.window.document))
    .finally(() => {
      Object.assign(globalThis, {
        window: prevWin,
        document: prevDoc,
        MutationObserver: prevMO,
        HTMLElement: prevHE,
      })
      dom.window.close()
    })
}

const flushMutations = (): Promise<void> =>
  new Promise((r) => setTimeout(r, 0)).then(() => new Promise((r) => setTimeout(r, 0)))

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() {
      return this
    },
  } as DOMRect
}

describe('@kewen/dsh-sidebar-plus', () => {
  it('parseSidebarColumn & parseRightbarColumn extract pixel track widths cleanly', () => {
    assert.equal(parseSidebarColumn('280px minmax(0, 1fr) 0px'), 280)
    assert.equal(parseSidebarColumn('0px minmax(0, 1fr) minmax(0, 1fr)'), 0)
    assert.equal(parseSidebarColumn('  312.5px 1fr'), 312.5)
    assert.equal(parseSidebarColumn('minmax(0, 1fr) 320px'), null)
    assert.equal(parseSidebarColumn('auto 1fr'), null)
    assert.equal(parseSidebarColumn(''), null)

    assert.equal(parseRightbarColumn('280px minmax(400px, 1fr) minmax(0px, 648px)'), 648)
    assert.equal(parseRightbarColumn('0px minmax(0px, 1fr) minmax(0px, 0px)'), 0)
    assert.equal(parseRightbarColumn('280px minmax(0, 1fr) 480.5px'), 480.5)
    assert.equal(parseRightbarColumn('280px 1fr auto'), null)

    assert.equal(SHELL_EASING, 'cubic-bezier(0.32, 0.72, 0, 1)')
    assert.equal(scaleFlightDuration(320, 274.5, 274.5), 320)
    assert.equal(scaleFlightDuration(320, 80, 280), 234)
    assert.equal(scaleFlightDuration(280, 4, 280), 160)
  })

  it('injectSidebarPlusStyles mounts data-plugin-css style with --dsh-ease-out curve and cleans up idempotently', async () => {
    await withDom('<!doctype html><html><head></head><body></body></html>', (_win, doc) => {
      const dispose = injectSidebarPlusStyles()
      const style = doc.head.querySelector<HTMLStyleElement>(`style[data-plugin-css="${STYLE_ID}"]`)
      assert.ok(style, 'plugin stylesheet mounted in document.head')
      assert.equal(style.textContent, SIDEBAR_PLUS_CSS)
      assert.match(
        style.textContent ?? '',
        /var\(--dsh-ease-out,\s*var\(--ds-ease-in-out,\s*ease-in-out\)\)/,
      )
      assert.match(style.textContent ?? '', /html\[data-dsh-dragging\]\s+iframe/)
      assert.match(
        style.textContent ?? '',
        /\[data-dsh-sp-flight\]\s+\[data-conversation-scroll\]\s*\{[^}]*overflow-x:\s*hidden\s*!important/,
      )
      assert.match(style.textContent ?? '', /corner-shape:\s*superellipse\(1\.7\)/)
      assert.match(style.textContent ?? '', /\[data-phase\]\s*\{\s*background:\s*transparent\s*!important/)
      assert.match(style.textContent ?? '', /html\[data-dsh-reduce-motion\]/)

      const dispose2 = injectSidebarPlusStyles()
      assert.equal(
        doc.head.querySelectorAll(`style[data-plugin-css="${STYLE_ID}"]`).length,
        1,
      )

      dispose()
      dispose()
      dispose2()
      assert.equal(doc.head.querySelector(`style[data-plugin-css="${STYLE_ID}"]`), null)
    })
  })

  it('SidebarWidthSync tracks gridTemplateColumns and manages [data-dragging] beginGlobalDrag() lifecycle', async () => {
    await withDom(
      '<!doctype html><html data-platform="darwin"><head></head><body><div id="frame" style="grid-template-columns: 264px minmax(0, 1fr) 0px"><div data-shell-overlay></div></div></body></html>',
      async (_win, doc) => {
        const root = doc.documentElement
        const frame = doc.getElementById('frame')!
        const sync = new SidebarWidthSync(root, doc)
        sync.start()

        assert.equal(root.style.getPropertyValue(WIDTH_VAR), '264px')
        assert.equal(root.hasAttribute(COMPOSITOR_ATTR), true)
        assert.equal(root.hasAttribute('data-dsh-dragging'), false)

        // Resize + start dragging: updates CSS var and activates global drag shield without launching FLIP
        frame.style.gridTemplateColumns = '310.4px minmax(0, 1fr) 480px'
        frame.setAttribute('data-dragging', '')
        await flushMutations()

        assert.equal(root.style.getPropertyValue(WIDTH_VAR), '310px')
        assert.equal(root.hasAttribute('data-dsh-dragging'), true)
        assert.equal(frame.hasAttribute(FLIGHT_ATTR), false)

        // Coexists with concurrent ref-counted beginGlobalDrag() callers
        const endExternalDrag = beginGlobalDrag(doc)
        frame.removeAttribute('data-dragging')
        await flushMutations()
        assert.equal(root.hasAttribute('data-dsh-dragging'), true, 'external drag still holds shield')
        endExternalDrag()
        assert.equal(root.hasAttribute('data-dsh-dragging'), false, 'shield released once all drags end')

        // Disposing while [data-dragging] is still set releases global drag and cleans up WIDTH_VAR
        frame.setAttribute('data-dragging', '')
        await flushMutations()
        assert.equal(root.hasAttribute('data-dsh-dragging'), true)

        sync.dispose()
        assert.equal(root.hasAttribute('data-dsh-dragging'), false, 'dispose releases active drag shield')
        assert.equal(root.hasAttribute(COMPOSITOR_ATTR), false, 'dispose removes compositor root attr')
        assert.equal(root.style.getPropertyValue(WIDTH_VAR), '', 'dispose removes --dsh-active-sidebar-width')
      },
    )
  })

  it('apply(ctx) wires inject + style + darwin sync and restores cleanly on effect dispose', async () => {
    assert.deepEqual(inject, ['sidebarRight'])
    await withDom(
      '<!doctype html><html data-platform="darwin"><head></head><body><div id="frame" style="grid-template-columns: 280px 1fr 0px"><div data-shell-overlay></div></div></body></html>',
      async (_win, doc) => {
        const disposers: Array<() => void> = []
        apply({
          effect(run) {
            disposers.push(run())
          },
        })
        assert.ok(doc.head.querySelector(`style[data-plugin-css="${STYLE_ID}"]`))
        assert.equal(doc.documentElement.style.getPropertyValue(WIDTH_VAR), '280px')

        const frame = doc.getElementById('frame')!
        frame.setAttribute('data-dragging', '')
        await flushMutations()
        assert.equal(doc.documentElement.hasAttribute('data-dsh-dragging'), true)

        while (disposers.length > 0) disposers.pop()?.()
        assert.equal(doc.head.querySelector(`style[data-plugin-css="${STYLE_ID}"]`), null)
        assert.equal(doc.documentElement.hasAttribute('data-dsh-dragging'), false)
        assert.equal(doc.documentElement.hasAttribute(COMPOSITOR_ATTR), false)
        assert.equal(doc.documentElement.style.getPropertyValue(WIDTH_VAR), '')
      },
    )
  })

  it('orchestrates GPU compositor FLIP for Left Sidebar collapse/expand + mid-flight reversal & Rightbar open/close/modes', async () => {
    const shellHtml = `
      <!doctype html>
      <html data-platform="darwin" data-hs-active="">
        <head></head>
        <body>
          <div id="frame" data-rightbar-collapsed="" style="grid-template-columns: 280px minmax(0px, 1fr) minmax(0px, 0px)">
            <div id="sidebarCol"><div class="_root"><div class="hs-list-root"></div></div></div>
            <div id="centerCol">
              <div class="_convRoot">
                <div data-window-drag>
                  <div class="_titleCluster">Title</div>
                  <div class="_headerUtilities"><button class="hs-info"></button></div>
                  <div class="_headerCorner"><button data-sidebar-right-expand></button></div>
                </div>
                <div id="convContent" data-conversation-content>
                  <div data-conversation-scroll>
                    <div id="turnRailSlot" class="_slot"><nav id="turnRailNav" class="_4if9eW_frame"></nav></div>
                    <div id="chatFlow" data-chat-flow>Messages</div>
                    <div data-composer-seat>
                      <div id="compStack"><div id="compCard" data-composer-card>Input</div></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div id="rightCol" data-rightbar-col>
              <div data-sidebar-right-session="s1">
                <div id="rightPanel" data-sidebar-right-panel="push" style="width: 600px">
                  <div data-dockkit-host="dock" data-dockkit-column="0">
                    <div id="stripTabs" data-dockkit-strip-tabs>Tab</div>
                    <div id="stripChrome" data-dockkit-strip-chrome><button>FS</button></div>
                    <div data-dockkit-pane-active><div data-sidebar-right-tab="t1"><div id="guideBody" class="_guide">Guide</div></div></div>
                  </div>
                </div>
              </div>
            </div>
            <div data-shell-bottom></div>
            <div data-shell-overlay></div>
          </div>
        </body>
      </html>
    `

    await withDom(shellHtml, async (win, doc) => {
      const waapi = installMockWaapi(win)
      const root = doc.documentElement
      const frame = doc.getElementById('frame')!
      const sidebarCol = doc.getElementById('sidebarCol')!
      const centerCol = doc.getElementById('centerCol')!
      const convContent = doc.getElementById('convContent')!
      const turnRailSlot = doc.getElementById('turnRailSlot')!
      const turnRailNav = doc.getElementById('turnRailNav')!
      const chatFlow = doc.getElementById('chatFlow')!
      const compCard = doc.getElementById('compCard')!
      const rightCol = doc.getElementById('rightCol')!
      const rightPanel = doc.getElementById('rightPanel')!
      const stripTabs = doc.getElementById('stripTabs')!
      const stripChrome = doc.getElementById('stripChrome')!
      const guideBody = doc.getElementById('guideBody')!

      let sidebarW = 280
      let rightW = 0
      let rightFs = false
      const winW = 1600
      const winH = 960

      frame.getBoundingClientRect = () => rect(0, 0, winW, winH)
      sidebarCol.getBoundingClientRect = () => {
        const w = sidebarCol.hasAttribute(LEFT_CLOSING_ATTR)
          ? Number.parseFloat(sidebarCol.style.width) || 280
          : sidebarW
        const tx = waapi.getLiveShift(sidebarCol)
        return rect(tx, 0, w, winH)
      }
      centerCol.getBoundingClientRect = () => {
        const l = sidebarW > 0 ? sidebarW + 0.5 : 6
        const r = rightW > 0 ? winW - rightW : winW - 6
        return rect(l, 6, Math.max(0, r - l), winH - 12)
      }
      Object.defineProperty(convContent, 'offsetWidth', {
        configurable: true,
        get: () => centerCol.getBoundingClientRect().width,
      })
      turnRailNav.getBoundingClientRect = () => {
        const c = centerCol.getBoundingClientRect()
        return c.width > 900 ? rect(c.left + 12, 320, 28, 180) : rect(0, 0, 0, 0)
      }
      chatFlow.getBoundingClientRect = () => {
        const c = centerCol.getBoundingClientRect()
        const w = Math.min(760, c.width - 64)
        return rect(c.left + (c.width - w) / 2, 80, w, 400)
      }
      compCard.getBoundingClientRect = () => {
        const c = centerCol.getBoundingClientRect()
        const w = Math.min(776, c.width - 48)
        return rect(c.left + (c.width - w) / 2, 820, w, 96)
      }
      rightCol.getBoundingClientRect = () => {
        if (rightCol.hasAttribute(RIGHT_CLOSING_ATTR)) {
          const w = Number.parseFloat(rightCol.style.width) || 594
          return rect(winW - 6 - w, 6, w, winH - 12)
        }
        if (rightW <= 0) return rect(winW, 0, 0, winH)
        return rect(winW - rightW, 6, rightW - 6, winH - 12)
      }
      rightPanel.getBoundingClientRect = () => {
        const tx = waapi.getLiveShift(rightPanel)
        if (rightFs) {
          const w = winW - sidebarW
          return rect(sidebarW + tx, 0, w, winH)
        }
        if (rightW <= 0 && !rightCol.hasAttribute(RIGHT_CLOSING_ATTR)) {
          return rect(winW + 600, 6, 600, winH - 12)
        }
        const pw = Number.parseFloat(rightPanel.style.width) || 600
        return rect(winW - 6 - pw + tx, 6, pw, winH - 12)
      }
      stripTabs.getBoundingClientRect = () => {
        const p = rightPanel.getBoundingClientRect()
        return rect(p.left + 12, p.top + 5, 120, 28)
      }
      guideBody.getBoundingClientRect = () => {
        const p = rightPanel.getBoundingClientRect()
        return rect(p.left + (p.width - 360) / 2, p.top + 120, 360, 400)
      }

      const sync = new SidebarWidthSync(root, doc)
      sync.start()
      assert.equal(frame.hasAttribute(CARD_ATTR), true, 'detects inset card mode')

      // 1) Collapse Left Sidebar (280px -> 0px)
      sidebarW = 0
      frame.setAttribute('data-sidebar-collapsed', '')
      frame.style.gridTemplateColumns = '0px minmax(0px, 1fr) minmax(0px, 0px)'
      await flushMutations()

      assert.equal(sidebarCol.hasAttribute(LEFT_CLOSING_ATTR), true)
      assert.equal(frame.hasAttribute(FLIGHT_ATTR), true)
      const collapseAnim = waapi.records.find((r) => r.el === sidebarCol && !r.cancelled)
      assert.ok(collapseAnim, 'sidebarCol WAAPI collapse flight started')
      assert.equal(collapseAnim.keyframes[0]?.transform, 'translate3d(0px, 0, 0)')
      assert.equal(collapseAnim.keyframes[1]?.transform, 'translate3d(-274.5px, 0, 0)')
      assert.equal(collapseAnim.options.duration, 280)
      assert.equal(collapseAnim.options.easing, SHELL_EASING)
      const chatAnim = waapi.records.find((r) => r.el === chatFlow && !r.cancelled)
      assert.ok(chatAnim, 'chatFlow FLIP glide started simultaneously')
      assert.equal(chatAnim.options.duration, 280)
      assert.equal(chatAnim.options.easing, SHELL_EASING)
      const railAnim = waapi.records.find((r) => r.el === turnRailSlot && !r.cancelled)
      assert.ok(railAnim, 'TurnNavigator outer .slot FLIP glide started simultaneously')
      assert.equal(railAnim.keyframes[0]?.transform, 'translate3d(274.5px, 0, 0)')
      assert.equal(
        convContent.parentElement?.style.getPropertyValue('--dsh-conversation-column-width'),
        '1588px',
        'pre-synced --dsh-conversation-column-width on Frame 0',
      )

      // 2) Interrupt mid-flight at -120px and re-expand Left Sidebar (0px -> 280px)
      waapi.setLiveShift(sidebarCol, -120) // visual right = 280 - 120 = 160px
      win.dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
      sidebarW = 280
      frame.removeAttribute('data-sidebar-collapsed')
      frame.style.gridTemplateColumns = '280px minmax(0px, 1fr) minmax(0px, 0px)'
      await flushMutations()

      assert.equal(collapseAnim.cancelled, true, 'previous collapse flight cancelled cleanly')
      assert.equal(sidebarCol.hasAttribute(LEFT_CLOSING_ATTR), false)
      assert.equal(sidebarCol.hasAttribute(LEFT_EXPANDING_ATTR), true)
      assert.equal(centerCol.hasAttribute(LEFT_EXPANDING_ATTR), true)
      const expandAnim = waapi.records.find((r) => r.el === sidebarCol && !r.cancelled)
      assert.ok(expandAnim, 're-expand flight started from mid-flight presentation value')
      assert.equal(
        expandAnim.keyframes[0]?.transform,
        'translate3d(-120px, 0, 0)',
        'handoff starts continuously at -120px instead of snapping back to -275px',
      )
      assert.equal(expandAnim.options.easing, SHELL_EASING)
      assert.ok(
        Number(expandAnim.options.duration) < 320 && Number(expandAnim.options.duration) >= 160,
        'mid-flight reversal scales duration proportionally to remaining span',
      )
      const expandChatAnim = waapi.records.find((r) => r.el === chatFlow && !r.cancelled)
      assert.equal(
        expandChatAnim?.options.duration,
        expandAnim.options.duration,
        'center FLIP stays locked to exact same scaled duration as sidebar',
      )
      const expandInnerAnim = waapi.records.find(
        (r) => r.el === sidebarCol.firstElementChild && !r.cancelled,
      )
      assert.ok(expandInnerAnim, 'innerRoot gentle fade-in accompanies left expand')
      assert.equal(expandInnerAnim.keyframes[1]?.opacity, 1)

      waapi.finishAll()
      assert.equal(sidebarCol.hasAttribute(LEFT_EXPANDING_ATTR), false)
      assert.equal(centerCol.hasAttribute(LEFT_EXPANDING_ATTR), false)
      assert.equal(frame.hasAttribute(FLIGHT_ATTR), false)

      // 3) Open Rightbar in Push mode (0px -> 600px)
      waapi.records.length = 0
      rightW = 600
      frame.removeAttribute('data-rightbar-collapsed')
      frame.style.gridTemplateColumns = '280px minmax(400px, 1fr) minmax(0px, 600px)'
      await flushMutations()

      assert.equal(rightCol.hasAttribute(RIGHT_OPENING_ATTR), true)
      assert.equal(centerCol.hasAttribute(RIGHT_OPENING_ATTR), true)
      const openRightAnim = waapi.records.find((r) => r.el === rightPanel && !r.cancelled)
      assert.ok(openRightAnim, 'rightPanel push slide-in started')
      assert.equal(openRightAnim.keyframes[0]?.transform, 'translate3d(600px, 0, 0)')
      assert.equal(openRightAnim.keyframes[1]?.transform, 'translate3d(0px, 0, 0)')

      waapi.finishAll()
      assert.equal(rightCol.hasAttribute(RIGHT_OPENING_ATTR), false)
      assert.equal(centerCol.hasAttribute(RIGHT_OPENING_ATTR), false)

      // 4) Switch Rightbar Push -> Fullscreen (态1 -> 态2): pure translate3d sheet + stripChrome counter-translate
      waapi.records.length = 0
      rightFs = true
      rightPanel.setAttribute('data-sidebar-right-panel', 'fullscreen')
      frame.setAttribute('data-rightbar-fullscreen', '')
      await flushMutations()

      assert.equal(
        frame.hasAttribute(FS_SETTLED_ATTR),
        false,
        'centerCol stays visible while fullscreen sheet glides',
      )
      const fsExpandAnim = waapi.records.find((r) => r.el === rightPanel && !r.cancelled)
      assert.ok(fsExpandAnim, 'fullscreen translate3d sheet glide started')
      assert.equal(fsExpandAnim.keyframes[0]?.transform, 'translate3d(720px, 0, 0)')
      assert.equal(fsExpandAnim.keyframes[1]?.transform, 'translate3d(0px, 0, 0)')
      const fsChromeAnim = waapi.records.find((r) => r.el === stripChrome && !r.cancelled)
      assert.ok(fsChromeAnim, 'stripChrome counter-translated to stay pinned at top-right')
      assert.equal(fsChromeAnim.keyframes[0]?.transform, 'translate3d(-720px, 0, 0)')
      waapi.finishAll()
      assert.equal(
        frame.hasAttribute(FS_SETTLED_ATTR),
        true,
        'FS_SETTLED_ATTR activates content-visibility: hidden once fullscreen settles',
      )

      // 5) Switch Fullscreen -> Push (态2 -> 态1): locks rightCol width and slides rightPanel back via translate3d
      waapi.records.length = 0
      rightFs = false
      rightPanel.setAttribute('data-sidebar-right-panel', 'push')
      frame.removeAttribute('data-rightbar-fullscreen')
      await flushMutations()

      assert.equal(frame.hasAttribute(FS_SETTLED_ATTR), false)
      assert.equal(frame.hasAttribute(FS_EXITING_ATTR), true)
      const fsRestoreAnim = waapi.records.find((r) => r.el === rightPanel && !r.cancelled)
      assert.ok(fsRestoreAnim, 'fullscreen restore translate3d started on rightPanel')
      assert.equal(fsRestoreAnim.keyframes[0]?.transform, 'translate3d(0px, 0, 0)')
      assert.equal(fsRestoreAnim.keyframes[1]?.transform, 'translate3d(720px, 0, 0)')
      const fsRestoreChrome = waapi.records.find((r) => r.el === stripChrome && !r.cancelled)
      assert.ok(fsRestoreChrome, 'stripChrome counter-translated during fullscreen restore')
      assert.equal(fsRestoreChrome.keyframes[1]?.transform, 'translate3d(-720px, 0, 0)')

      // 5b) Interrupt Fullscreen -> Push mid-flight at tx = +300px (left = 580px) and reverse back to Fullscreen
      waapi.setLiveShift(rightPanel, 300)
      win.dispatchEvent(new win.Event('pointerdown', { bubbles: true }))
      rightFs = true
      rightPanel.setAttribute('data-sidebar-right-panel', 'fullscreen')
      frame.setAttribute('data-rightbar-fullscreen', '')
      await flushMutations()

      assert.equal(fsRestoreAnim.cancelled, true, 'fullscreen restore cancelled cleanly on reversal')
      assert.equal(frame.hasAttribute(FS_EXITING_ATTR), false)
      const fsReverseAnim = waapi.records.find((r) => r.el === rightPanel && !r.cancelled)
      assert.ok(fsReverseAnim, 're-entering fullscreen mid-flight glides from live panel position')
      assert.equal(
        fsReverseAnim.keyframes[0]?.transform,
        'translate3d(300px, 0, 0)',
        'reverses smoothly from +300px instead of snapping to 0px via locked rightCol width',
      )
      waapi.finishAll()
      assert.equal(frame.hasAttribute(FS_SETTLED_ATTR), true)

      // Restore back to Push cleanly before step 6
      waapi.records.length = 0
      rightFs = false
      rightPanel.setAttribute('data-sidebar-right-panel', 'push')
      frame.removeAttribute('data-rightbar-fullscreen')
      await flushMutations()
      waapi.finishAll()
      assert.equal(frame.hasAttribute(FS_EXITING_ATTR), false)
      assert.equal(rightPanel.hasAttribute('data-dsh-sp-panel-lock'), false)

      // 6) Close Rightbar (600px -> 0px) and verify synchronous dispose mid-flight leaves zero residue
      waapi.records.length = 0
      rightW = 0
      frame.setAttribute('data-rightbar-collapsed', '')
      frame.style.gridTemplateColumns = '280px minmax(0px, 1fr) minmax(0px, 0px)'
      await flushMutations()

      assert.equal(rightCol.hasAttribute(RIGHT_CLOSING_ATTR), true)
      sync.dispose()
      assert.equal(rightCol.hasAttribute(RIGHT_CLOSING_ATTR), false, 'dispose clears RIGHT_CLOSING_ATTR')
      assert.equal(frame.hasAttribute(FLIGHT_ATTR), false, 'dispose clears FLIGHT_ATTR')
      assert.equal(frame.hasAttribute(CARD_ATTR), false, 'dispose clears CARD_ATTR')
    })
  })

  it('skips phantom slide animation when switching sessions with different rightbar states', async () => {
    const html = `
      <!doctype html>
      <html data-platform="darwin" data-hs-active="">
        <head></head>
        <body>
          <div id="frame" style="grid-template-columns: 280px minmax(400px, 1fr) minmax(0px, 500px)">
            <div id="sidebarCol"><div class="_root"><div class="hs-list-root"></div></div></div>
            <div id="centerCol"><div data-conversation-content></div></div>
            <div id="rightCol" data-rightbar-col>
              <div id="s1" data-sidebar-right-session="s1"><div data-sidebar-right-panel="push"></div></div>
              <div id="s2" data-sidebar-right-session="s2" hidden><div data-sidebar-right-panel="push"></div></div>
            </div>
            <div data-shell-overlay></div>
          </div>
        </body>
      </html>
    `
    await withDom(html, async (win, doc) => {
      const waapi = installMockWaapi(win)
      const frame = doc.getElementById('frame')!
      const s1 = doc.getElementById('s1')!
      const s2 = doc.getElementById('s2')!
      frame.getBoundingClientRect = () => rect(0, 0, 1440, 900)

      const sync = new SidebarWidthSync(doc.documentElement, doc)
      sync.start()

      // Switch active session s1 (open) -> s2 (collapsed)
      s1.setAttribute('hidden', '')
      s2.removeAttribute('hidden')
      frame.setAttribute('data-rightbar-collapsed', '')
      frame.style.gridTemplateColumns = '280px minmax(0px, 1fr) minmax(0px, 0px)'
      await flushMutations()

      assert.equal(waapi.records.length, 0, 'session switch snaps instantly with zero phantom animation')
      assert.equal(frame.hasAttribute(FLIGHT_ATTR), false)

      // Also verify in-app html[data-dsh-reduce-motion] suppresses sliding FLIP flights
      doc.documentElement.setAttribute('data-dsh-reduce-motion', '')
      frame.setAttribute('data-sidebar-collapsed', '')
      frame.style.gridTemplateColumns = '0px minmax(0px, 1fr) minmax(0px, 0px)'
      await flushMutations()
      assert.equal(waapi.records.length, 0, 'data-dsh-reduce-motion skips sliding FLIP flight')

      sync.dispose()
    })
  })

  it('lib/client.js inline-bundles @kewen/dsh-ui helpers with zero external @kewen/dsh-ui references', () => {
    const bundlePath = resolve(pluginRoot, 'lib', 'client.js')
    const bundle = readFileSync(bundlePath, 'utf8')
    assert.match(bundle, /window\.__ModuleLoader__\.load\(\{\s*id:\s*"@kewen\/dsh-sidebar-plus"/)
    assert.doesNotMatch(bundle, /require\s*\(\s*['"]@kewen\/dsh-ui/)
    assert.doesNotMatch(bundle, /from\s+['"]@kewen\/dsh-ui/)
    assert.match(bundle, /data-dsh-dragging/)
    assert.match(bundle, /data-plugin-css/)
    assert.match(bundle, /data-dsh-sp-compositor/)
  })
})

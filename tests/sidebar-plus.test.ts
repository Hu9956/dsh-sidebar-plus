import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { beginGlobalDrag } from '@kewen/dsh-ui/host-bridge'
import {
  apply,
  CLOSING_ATTR,
  COMPOSITOR_ATTR,
  inject,
  injectSidebarPlusStyles,
  parseRightbarColumn,
  parseSidebarColumn,
  SIDEBAR_CLOSING_ATTR,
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

function withDom<T>(
  html: string,
  fn: (win: JsdomInstance['window'], doc: Document) => Promise<T> | T,
): Promise<T> {
  const dom = new JSDOM(html)
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevMO = globalThis.MutationObserver
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    MutationObserver: dom.window.MutationObserver,
  })
  return Promise.resolve()
    .then(() => fn(dom.window, dom.window.document))
    .finally(() => {
      Object.assign(globalThis, {
        window: prevWin,
        document: prevDoc,
        MutationObserver: prevMO,
      })
      dom.window.close()
    })
}

const flushMutations = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('@kewen/dsh-sidebar-plus', () => {
  it('parseSidebarColumn & parseRightbarColumn extract leading and trailing pixel column widths', () => {
    assert.equal(parseSidebarColumn('280px minmax(0, 1fr) 0px'), 280)
    assert.equal(parseSidebarColumn('0px minmax(0, 1fr) minmax(0, 1fr)'), 0)
    assert.equal(parseSidebarColumn('  312.5px 1fr'), 312.5)
    assert.equal(parseSidebarColumn('minmax(0, 1fr) 320px'), null)
    assert.equal(parseSidebarColumn('auto 1fr'), null)
    assert.equal(parseSidebarColumn(''), null)

    assert.equal(parseRightbarColumn('280px minmax(0, 1fr) 440px'), 440)
    assert.equal(parseRightbarColumn('0px minmax(0, 1fr) 0px'), 0)
    assert.equal(parseRightbarColumn('280px minmax(0, 1fr) 512.5px  '), 512.5)
    assert.equal(parseRightbarColumn('280px 1fr'), null)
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

      // Re-injecting updates in place without duplicating <style>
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
        assert.equal(root.hasAttribute('data-dsh-dragging'), false)

        // Resize + start dragging: updates CSS var and activates global drag shield
        frame.style.gridTemplateColumns = '310.4px minmax(0, 1fr) 480px'
        frame.setAttribute('data-dragging', '')
        await flushMutations()

        assert.equal(root.style.getPropertyValue(WIDTH_VAR), '310px')
        assert.equal(root.hasAttribute('data-dsh-dragging'), true)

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

  it('SidebarWidthSync drives GPU compositor FLIP across open, close, 3-state width transitions, and ⌘B fullscreen toggle', async () => {
    await withDom(
      `<!doctype html><html data-platform="darwin"><head></head><body>
        <div id="frame" data-rightbar-collapsed="" style="grid-template-columns: 280px minmax(0, 1fr) 0px">
          <div id="leftCol"></div>
          <div id="centerCol"><div id="chatScroll" data-conversation-scroll=""></div></div>
          <div id="rightCol" data-rightbar-col="">
            <div data-sidebar-right-session="">
              <aside id="rightPanel" data-sidebar-right-panel="push"></aside>
            </div>
          </div>
          <div data-shell-overlay=""></div>
        </div>
      </body></html>`,
      async (win, doc) => {
        Object.defineProperty(win, 'innerWidth', { value: 1440, configurable: true })
        assert.match(SIDEBAR_PLUS_CSS, /content-visibility:\s*hidden\s*!important/)

        const anims: Array<{ el: HTMLElement; keyframes: Keyframe[]; finish: () => void; cancelled: boolean }> = []
        const installAnimMock = (el: HTMLElement) => {
          ;(el as unknown as { animate: (kf: Keyframe[]) => unknown }).animate = (keyframes: Keyframe[]) => {
            const rec = {
              el,
              keyframes,
              cancelled: false,
              animObj: {
                onfinish: null as (() => void) | null,
                oncancel: null as (() => void) | null,
                cancel() {
                  rec.cancelled = true
                },
              },
              finish() {
                rec.animObj.onfinish?.()
              },
            }
            anims.push(rec)
            return rec.animObj
          }
        }

        const root = doc.documentElement
        const frame = doc.getElementById('frame')!
        const leftCol = doc.getElementById('leftCol')!
        const chatScroll = doc.getElementById('chatScroll')!
        const rightCol = doc.getElementById('rightCol')!
        const rightPanel = doc.getElementById('rightPanel')!
        for (const el of [leftCol, chatScroll, rightCol, rightPanel]) installAnimMock(el)

        const sync = new SidebarWidthSync(root, doc)
        sync.start()
        assert.equal(root.hasAttribute(COMPOSITOR_ATTR), true)
        assert.equal(anims.length, 0, 'initial bind never fires spurious animations')

        // 1. Open right workbench into State 1 (push, 420px): rightCol + chatScroll both glide on GPU
        frame.removeAttribute('data-rightbar-collapsed')
        frame.style.gridTemplateColumns = '280px minmax(0, 1fr) 420px'
        await flushMutations()
        assert.equal(anims.length, 2)
        assert.equal(anims[0]!.el, rightCol)
        assert.deepEqual(anims[0]!.keyframes[0], { transform: 'translate3d(432px, 0, 0)' })
        assert.equal(anims[1]!.el, chatScroll)
        assert.deepEqual(anims[1]!.keyframes[0], { transform: 'translate3d(210px, 0, 0)' })
        anims[0]!.finish()
        anims[1]!.finish()
        assert.equal(rightCol.style.zIndex, '')

        // 2. State 1 -> State 2 (wide workbench: fullscreen + left sidebar open): clipPath reveal from 420px to 1160px (deltaW = 740px)
        anims.length = 0
        rightPanel.setAttribute('data-sidebar-right-panel', 'fullscreen')
        frame.setAttribute('data-rightbar-fullscreen', '')
        await flushMutations()
        assert.equal(anims.length, 1)
        assert.equal(anims[0]!.el, rightPanel)
        assert.deepEqual(anims[0]!.keyframes[0], { clipPath: 'inset(6px 6px 6px 740px round 0px 15px 15px 0px)' })
        anims[0]!.finish()

        // 3. State 2 -> State 3 (⌘B collapse left sidebar while fullscreen): leftCol detaches with SIDEBAR_CLOSING_ATTR and slides out -280px
        anims.length = 0
        frame.setAttribute('data-sidebar-collapsed', '')
        frame.style.gridTemplateColumns = '0px minmax(0, 1fr) 420px'
        await flushMutations()
        assert.equal(root.style.getPropertyValue(WIDTH_VAR), '0px')
        assert.equal(leftCol.hasAttribute(SIDEBAR_CLOSING_ATTR), true)
        assert.equal(leftCol.style.width, '280px')
        assert.equal(anims.length, 1)
        assert.equal(anims[0]!.el, leftCol)
        assert.deepEqual(anims[0]!.keyframes[1], { transform: 'translate3d(-280px, 0, 0)' })
        anims[0]!.finish()
        assert.equal(leftCol.hasAttribute(SIDEBAR_CLOSING_ATTR), false)
        assert.equal(leftCol.style.width, '')

        // 4. State 3 -> State 1 (exit fullscreen back to push)
        anims.length = 0
        frame.removeAttribute('data-sidebar-collapsed')
        frame.style.gridTemplateColumns = '280px minmax(0, 1fr) 420px'
        await flushMutations()
        anims.forEach((a) => a.finish())
        anims.length = 0
        rightPanel.setAttribute('data-sidebar-right-panel', 'push')
        frame.removeAttribute('data-rightbar-fullscreen')
        await flushMutations()
        assert.equal(anims.length, 2, 'fullscreen->push settles rightCol and chatScroll')
        anims.forEach((a) => a.finish())

        // 5. Close right workbench (State 1 -> Collapsed): holds CLOSING_ATTR + 420px out-of-flow during 220ms exit, then cleans up 100%
        anims.length = 0
        frame.setAttribute('data-rightbar-collapsed', '')
        frame.style.gridTemplateColumns = '280px minmax(0, 1fr) 0px'
        await flushMutations()
        assert.equal(rightCol.hasAttribute(CLOSING_ATTR), true)
        assert.equal(rightCol.style.width, '420px')
        assert.equal(anims.length, 2)
        assert.deepEqual(anims[0]!.keyframes[1], { transform: 'translate3d(436px, 0, 0)', opacity: 0.85 })
        assert.deepEqual(anims[1]!.keyframes[0], { transform: 'translate3d(-210px, 0, 0)' })
        anims[0]!.finish()
        anims[1]!.finish()
        assert.equal(rightCol.hasAttribute(CLOSING_ATTR), false, 'zero closing residue at rest')
        assert.equal(rightCol.style.width, '', 'zero inline width residue at rest')

        sync.dispose()
        assert.equal(root.hasAttribute(COMPOSITOR_ATTR), false)
      },
    )
  })

  it('lib/client.js inline-bundles @kewen/dsh-ui helpers with zero external @kewen/dsh-ui references', () => {
    const bundlePath = resolve(pluginRoot, 'lib', 'client.js')
    const bundle = readFileSync(bundlePath, 'utf8')
    assert.match(bundle, /window\.__ModuleLoader__\.load\(\{\s*id:\s*"@kewen\/dsh-sidebar-plus"/)
    assert.doesNotMatch(bundle, /require\s*\(\s*['"]@kewen\/dsh-ui/)
    assert.doesNotMatch(bundle, /from\s+['"]@kewen\/dsh-ui/)
    assert.match(bundle, /data-dsh-dragging/)
    assert.match(bundle, /data-plugin-css/)
  })
})

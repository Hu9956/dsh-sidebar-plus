window.__ModuleLoader__.load({
	id: "@kewen/dsh-sidebar-plus",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		require("react");
		//#region ../packages/dsh-ui/src/host-bridge.ts
		const dragRefCounts = /* @__PURE__ */ new WeakMap();
		/**
		* 全局拖拽防吞指针盾：按根节点做引用计数维护 html[data-dsh-dragging]，
		* 分屏条或浮窗拖拽期间全局锁定 user-select: none 与 iframe { pointer-events: none !important }。
		*/
		function beginGlobalDrag(doc) {
			const root = (doc ?? (typeof document !== "undefined" ? document : void 0))?.documentElement;
			if (!root) return () => {};
			const prev = dragRefCounts.get(root) ?? 0;
			dragRefCounts.set(root, prev + 1);
			root.setAttribute("data-dsh-dragging", "");
			let ended = false;
			return () => {
				if (ended) return;
				ended = true;
				const current = dragRefCounts.get(root) ?? 1;
				const next = Math.max(0, current - 1);
				if (next === 0) {
					dragRefCounts.delete(root);
					root.removeAttribute("data-dsh-dragging");
				} else dragRefCounts.set(root, next);
			};
		}
		//#endregion
		//#region ../packages/dsh-ui/src/style-sheet.ts
		function findStyleByAttr(head, attrName, attrVal) {
			if (typeof head.querySelector === "function") {
				const found = head.querySelector(`style[${attrName}="${attrVal}"]`);
				if (found) return found;
			}
			const nodes = head.children ?? head.childNodes ?? [];
			for (let i = 0; i < nodes.length; i += 1) {
				const node = nodes[i];
				if (node && typeof node.tagName === "string" && node.tagName.toLowerCase() === "style" && node.getAttribute?.(attrName) === attrVal) return node;
			}
			return null;
		}
		/**
		* 幂等挂载插件私有样式表并返回卸载清理函数；重复调用只原地更新内容，不重复造节点。
		*/
		function injectPluginStyles(styleId, css) {
			if (typeof document === "undefined" || !document.head) return () => {};
			let style = findStyleByAttr(document.head, "data-plugin-css", styleId);
			if (style === null) {
				style = document.createElement("style");
				style.setAttribute("data-plugin-css", styleId);
				if (style.dataset) style.dataset.pluginCss = styleId;
				document.head.appendChild(style);
			}
			style.textContent = css;
			const owned = style;
			let disposed = false;
			return () => {
				if (disposed) return;
				disposed = true;
				owned.remove();
			};
		}
		//#endregion
		//#region ../packages/dsh-ui/src/motion.ts
		const DEFAULT_FLIP_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
		const ACTIVE_FLIPS = /* @__PURE__ */ new WeakMap();
		/**
		* 检测当前环境是否开启了系统级「减少动态效果」（prefers-reduced-motion: reduce）。
		*/
		function prefersReducedMotion(doc) {
			try {
				const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);
				return Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
			} catch {
				return false;
			}
		}
		/**
		* 中止目标元素上由 runCompositorFlip 启动的合成层动画（若存在）。
		*/
		function cancelCompositorFlip(el) {
			if (!el) return;
			ACTIVE_FLIPS.get(el)?.cancel();
		}
		/**
		* 08.2 合成层 FLIP 位移原语（第 0 帧真实 DOM 到位 + GPU WAAPI 反向归零）：
		* - 自动覆盖同一节点上未结束的旧飞行，避免动画叠加；
		* - 自动遵循 prefers-reduced-motion: reduce 降级或瞬时落位；
		* - 同时绑定 anim.onfinish 与 duration + 32ms 安全兜底定时器，落定时调用 anim.cancel() 确保零残留合成层。
		*/
		function runCompositorFlip(el, options) {
			if (!el) {
				options.onFinish?.(false);
				return {
					active: false,
					cancel: () => {}
				};
			}
			while (ACTIVE_FLIPS.has(el)) {
				const prev = ACTIVE_FLIPS.get(el);
				ACTIVE_FLIPS.delete(el);
				prev?.cancel();
			}
			const reduced = prefersReducedMotion(el.ownerDocument);
			const keyframes = reduced ? options.reducedMotionKeyframes : options.keyframes;
			const duration = reduced ? options.reducedMotionDuration ?? 150 : options.duration ?? 400;
			const easing = reduced ? "ease-out" : options.easing ?? DEFAULT_FLIP_EASING;
			if (!keyframes || keyframes.length < 2 || duration <= 0 || typeof el.animate !== "function") {
				options.onFinish?.(false);
				return {
					active: false,
					cancel: () => {}
				};
			}
			let settled = false;
			let anim = null;
			let timer = null;
			const settle = (cancelled) => {
				if (settled) return;
				settled = true;
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
				if (ACTIVE_FLIPS.get(el) === handle) ACTIVE_FLIPS.delete(el);
				if (anim !== null) {
					anim.onfinish = null;
					anim.oncancel = null;
					try {
						anim.cancel();
					} catch {}
					anim = null;
				}
				options.onFinish?.(cancelled);
			};
			const handle = {
				get active() {
					return !settled;
				},
				cancel() {
					settle(true);
				}
			};
			try {
				anim = el.animate(keyframes, {
					duration,
					easing
				});
			} catch {
				options.onFinish?.(false);
				return {
					active: false,
					cancel: () => {}
				};
			}
			ACTIVE_FLIPS.set(el, handle);
			anim.onfinish = () => settle(false);
			anim.oncancel = () => settle(true);
			timer = setTimeout(() => settle(false), Math.max(16, Math.ceil(duration) + 32));
			return handle;
		}
		//#endregion
		//#region src/client/shell-motion.ts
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
		const FLIGHT_ATTR = "data-dsh-sp-flight";
		const CARD_ATTR = "data-dsh-sp-card";
		const FS_SETTLED_ATTR = "data-dsh-sp-fs-settled";
		const FS_EXITING_ATTR = "data-dsh-sp-fs-exiting";
		const FS_LEFT_EXPANDING_ATTR = "data-dsh-sp-fs-left-exp";
		const LEFT_CLOSING_ATTR = "data-dsh-sp-left-closing";
		const LEFT_EXPANDING_ATTR = "data-dsh-sp-left-expanding";
		const RIGHT_OPENING_ATTR = "data-dsh-sp-right-opening";
		const RIGHT_CLOSING_ATTR = "data-dsh-sp-right-closing";
		const RIGHT_CLOSING_FS_ATTR = "data-dsh-sp-right-closing-fs";
		const LEFT_DELTA_VAR = "--dsh-sp-left-delta";
		const LEFT_CLOSE_W_VAR = "--dsh-sp-left-close-w";
		const LAST_SIDEBAR_W_VAR = "--dsh-sp-last-sidebar-w";
		const RIGHT_DELTA_VAR = "--dsh-sp-right-delta";
		const SCROLL_PAD_L_VAR = "--dsh-sp-scroll-pad-l";
		const SCROLL_PAD_R_VAR = "--dsh-sp-scroll-pad-r";
		const CARD_BG_VAR = "--dsh-sp-card-bg";
		const CONTENT_WIDTH_PREF_KEY = "dsh.conversation.contentWidth";
		const CONTENT_MIN_PX = 640;
		const CONTENT_EDGE_BUDGET_PX = 176;
		const SHELL_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
		/**
		* 半途反向打断时按剩余行程比例自适应收敛时长（t ∝ √d，满行程保持 100% 基准时长）：
		* 消除短程折返仍跑满全程导致的拖沓感，同时保证同轮所有协同合成层共享完全一致的毫秒数。
		*/
		function scaleFlightDuration(baseDuration, travelPx, fullSpanPx, minDuration = 160) {
			if (!(fullSpanPx > 1) || !(travelPx >= 0)) return baseDuration;
			const ratio = Math.min(1, Math.max(0, travelPx / fullSpanPx));
			if (ratio >= .96) return baseDuration;
			const scaled = Math.round(baseDuration * (.42 + .58 * Math.sqrt(ratio)));
			return Math.max(minDuration, Math.min(baseDuration, scaled));
		}
		function readRect(el) {
			if (!el || typeof el.getBoundingClientRect !== "function") return null;
			const r = el.getBoundingClientRect();
			if (!Number.isFinite(r.left) || !Number.isFinite(r.width)) return null;
			return {
				left: r.left,
				right: r.right,
				top: r.top,
				bottom: r.bottom,
				width: r.width,
				height: r.height
			};
		}
		function isVisibleRect(r) {
			return r !== null && r.width > .5 && r.height > .5;
		}
		function centerX(r) {
			return r.left + r.width * .5;
		}
		/** 对齐 macOS @2x Retina 物理像素（0.5 CSS px 步进），消除 0.5px 描边交界处的 1 物理像素跳变 */
		function roundPx(value) {
			const half = Math.round(value * 2) / 2;
			return Object.is(half, -0) ? 0 : half;
		}
		function isHtmlEl(node) {
			return typeof node === "object" && node !== null && node.nodeType === 1;
		}
		function findRightCol(frame) {
			return frame.querySelector(":scope > [data-rightbar-col]") ?? null;
		}
		function findCenterCol(frame, rightCol = findRightCol(frame)) {
			const prev = rightCol?.previousElementSibling;
			return isHtmlEl(prev) ? prev : null;
		}
		function findSidebarCol(frame, centerCol = findCenterCol(frame)) {
			let cur = centerCol?.previousElementSibling ?? null;
			while (cur) {
				if (isHtmlEl(cur) && !cur.hasAttribute("data-sidebar-mask") && !cur.hasAttribute("data-shell-overlay")) return cur;
				cur = cur.previousElementSibling;
			}
			const first = frame.firstElementChild;
			if (isHtmlEl(first) && !first.hasAttribute("data-sidebar-mask") && !first.hasAttribute("data-shell-overlay") && !first.hasAttribute("data-rightbar-col") && first !== centerCol) return first;
			return null;
		}
		function findActiveRightPanel(frame) {
			return frame.querySelector("[data-sidebar-right-session]:not([hidden]) [data-sidebar-right-panel]") ?? frame.querySelector("[data-sidebar-right-panel]") ?? null;
		}
		function findChatFlowTarget(centerCol) {
			if (!centerCol) return null;
			const scroller = centerCol.querySelector("[data-conversation-scroll]");
			if (scroller) {
				const chatFlow = scroller.querySelector("[data-chat-flow]") ?? scroller.querySelector("[class*=\"_column\"]");
				if (chatFlow) return chatFlow;
			}
			const content = centerCol.querySelector("[data-conversation-content]");
			if (content) {
				const hero = content.querySelector("[class*=\"_heroShell\"], [class*=\"_hero\"]");
				if (hero) return hero;
			}
			return centerCol.querySelector("[data-global-panel] > *") ?? null;
		}
		function findComposerCard(centerCol) {
			if (!centerCol) return null;
			return centerCol.querySelector("[data-composer-seat] [data-composer-card], [data-composer-seat] [class*=\"_card\"]") ?? null;
		}
		function findComposerChildren(centerCol) {
			if (!centerCol) return [];
			const seat = centerCol.querySelector("[data-composer-seat]");
			if (!seat) return [];
			return Array.from(seat.children).filter(isHtmlEl);
		}
		function findTurnRailNav(centerCol) {
			if (!centerCol) return null;
			return centerCol.querySelector("[data-conversation-scroll] nav[class*=\"_frame\"]") ?? null;
		}
		function findToBottomButton(centerCol) {
			if (!centerCol) return null;
			return centerCol.querySelector("[data-conversation-scroll] button[class*=\"_toBottom\"]") ?? null;
		}
		function findHeaderElements(centerCol) {
			const header = centerCol?.querySelector("[data-window-drag]") ?? null;
			if (!header) return {
				title: null,
				tabs: null,
				actions: null,
				utils: null,
				corner: null
			};
			return {
				title: header.querySelector("[class*=\"_titleCluster\"]") ?? null,
				tabs: header.querySelector("[class*=\"_viewTabs\"]") ?? null,
				actions: header.querySelector("[class*=\"_headerActions\"]") ?? null,
				utils: header.querySelector("[class*=\"_headerUtilities\"]") ?? null,
				corner: header.querySelector("[class*=\"_headerCorner\"]") ?? null
			};
		}
		function findRightInnerTargets(panelEl) {
			if (!panelEl) return {
				stripTabs: null,
				addTabBtn: null,
				paneBody: null,
				isCenteredGuide: false
			};
			const stripTabs = panelEl.querySelector("[data-dockkit-strip-tabs]") ?? null;
			const nextSib = stripTabs?.nextElementSibling ?? null;
			const addTabBtn = isHtmlEl(nextSib) && !nextSib.hasAttribute("data-dockkit-strip-fill") ? nextSib : null;
			const innerChild = panelEl.querySelector("[data-dockkit-pane-active] [data-sidebar-right-tab] > *, [data-dockkit-pane] [data-sidebar-right-tab] > *") ?? null;
			const isCenteredGuide = Boolean(innerChild?.matches?.("[class*=\"_guide\"]")) || Boolean(innerChild?.querySelector?.("[class*=\"_guide\"]"));
			const dockPaneBody = panelEl.querySelector("[data-dockkit-pane-active] > :not(:has([data-dockkit-strip])), [data-dockkit-pane] > :not(:has([data-dockkit-strip]))") ?? null;
			return {
				stripTabs,
				addTabBtn,
				paneBody: isCenteredGuide ? innerChild : dockPaneBody ?? innerChild,
				isCenteredGuide
			};
		}
		function findPinnedInfoPanel(doc) {
			const panel = doc.querySelector(".hs-info-panel");
			if (!panel) return null;
			if (panel.style.visibility === "hidden") return null;
			return panel;
		}
		function captureAnchors(frame, doc, now = Date.now()) {
			const rightCol = findRightCol(frame);
			const centerCol = findCenterCol(frame, rightCol);
			const sidebarCol = findSidebarCol(frame, centerCol);
			const rightPanel = findActiveRightPanel(frame);
			const hdr = findHeaderElements(centerCol);
			const chatFlow = findChatFlowTarget(centerCol);
			const composerCard = findComposerCard(centerCol);
			const turnRail = findTurnRailNav(centerCol);
			const toBottomBtn = findToBottomButton(centerCol);
			const rightInner = findRightInnerTargets(rightPanel);
			const infoRect = readRect(findPinnedInfoPanel(doc));
			let sidebarInnerOpacity = 1;
			const innerRoot = sidebarCol?.firstElementChild;
			if (isHtmlEl(innerRoot)) try {
				const parsedOp = Number.parseFloat(doc.defaultView?.getComputedStyle?.(innerRoot)?.opacity ?? "1");
				if (Number.isFinite(parsedOp)) sidebarInnerOpacity = Math.min(1, Math.max(0, parsedOp));
			} catch {
				sidebarInnerOpacity = 1;
			}
			return {
				capturedAt: now,
				leftWasClosing: Boolean(sidebarCol?.hasAttribute("data-dsh-sp-left-closing") || sidebarCol?.hasAttribute("data-dsh-sp-left-expanding")),
				rightWasClosing: Boolean(rightCol?.hasAttribute("data-dsh-sp-right-closing") || rightCol?.hasAttribute("data-dsh-sp-right-opening")),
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
				infoPanelVisible: isVisibleRect(infoRect)
			};
		}
		/**
		* 与宿主 `ConversationWidthControls` 同构预同步 `--dsh-conversation-column-width` 与 `--dsh-chat-user-width`：
		* 保证在第 0 帧测量 `Last` 时正文宽度已处于终态，且后续同帧 `ResizeObserver` 因属性值未变直接短路跳过二次重排。
		*/
		function preSyncConversationColumnWidth(centerCol, doc) {
			if (!centerCol) return;
			const container = centerCol.querySelector("[data-conversation-content]");
			if (!container) return;
			const target = container.parentElement ?? container;
			const column = container.offsetWidth;
			if (!(column > 0)) return;
			target.style.setProperty("--dsh-conversation-column-width", `${column}px`);
			let preference = null;
			try {
				const raw = (doc.defaultView ?? (typeof window !== "undefined" ? window : null))?.localStorage?.getItem(CONTENT_WIDTH_PREF_KEY) ?? null;
				if (raw !== null) {
					const parsed = Number(raw);
					if (Number.isFinite(parsed) && parsed > 0) preference = parsed;
				}
			} catch {
				preference = null;
			}
			if (preference !== null) {
				const max = Math.max(CONTENT_MIN_PX, column - CONTENT_EDGE_BUDGET_PX);
				const resolved = Math.min(Math.max(preference, CONTENT_MIN_PX), max);
				target.style.setProperty("--dsh-chat-user-width", `${resolved}px`);
			}
		}
		var ShellMotionEngine = class {
			doc;
			onSettled;
			animatedEls = /* @__PURE__ */ new Set();
			activeFlights = 0;
			disposed = false;
			constructor(doc, onSettled) {
				this.doc = doc;
				this.onSettled = onSettled;
			}
			get isFlying() {
				return this.activeFlights > 0;
			}
			dispose(frame) {
				this.disposed = true;
				this.cancelAll(frame);
				if (frame) {
					frame.removeAttribute(CARD_ATTR);
					frame.removeAttribute(FS_SETTLED_ATTR);
				}
			}
			syncRestingAttributes(frame, state) {
				if (this.disposed) return;
				if (state.insetCard) {
					if (!frame.hasAttribute("data-dsh-sp-card")) frame.setAttribute(CARD_ATTR, "");
				} else if (frame.hasAttribute("data-dsh-sp-card")) frame.removeAttribute(CARD_ATTR);
				if (!this.isFlying) {
					if (state.rightFullscreen && !state.rightCollapsed) {
						if (!frame.hasAttribute("data-dsh-sp-fs-settled")) frame.setAttribute(FS_SETTLED_ATTR, "");
					} else if (frame.hasAttribute("data-dsh-sp-fs-settled")) frame.removeAttribute(FS_SETTLED_ATTR);
				}
			}
			cancelAll(frame) {
				for (const el of Array.from(this.animatedEls)) cancelCompositorFlip(el);
				this.animatedEls.clear();
				this.activeFlights = 0;
				if (!frame) return;
				frame.removeAttribute(FLIGHT_ATTR);
				frame.removeAttribute(FS_EXITING_ATTR);
				frame.removeAttribute(FS_LEFT_EXPANDING_ATTR);
				const rightCol = findRightCol(frame);
				const centerCol = findCenterCol(frame, rightCol);
				const sidebarCol = findSidebarCol(frame, centerCol);
				const rightPanel = findActiveRightPanel(frame);
				this.cleanSidebarCol(sidebarCol);
				this.cleanCenterCol(centerCol);
				this.cleanRightCol(rightCol, rightPanel);
			}
			cleanSidebarCol(sidebarCol) {
				if (!sidebarCol) return;
				sidebarCol.removeAttribute(LEFT_CLOSING_ATTR);
				sidebarCol.removeAttribute(LEFT_EXPANDING_ATTR);
				sidebarCol.style.removeProperty("width");
				sidebarCol.style.removeProperty("z-index");
				sidebarCol.style.removeProperty(LEFT_CLOSE_W_VAR);
			}
			cleanCenterCol(centerCol) {
				if (!centerCol) return;
				centerCol.removeAttribute(LEFT_EXPANDING_ATTR);
				centerCol.removeAttribute(RIGHT_OPENING_ATTR);
				centerCol.style.removeProperty(LEFT_DELTA_VAR);
				centerCol.style.removeProperty(RIGHT_DELTA_VAR);
				centerCol.style.removeProperty(SCROLL_PAD_L_VAR);
				centerCol.style.removeProperty(SCROLL_PAD_R_VAR);
				centerCol.style.removeProperty(CARD_BG_VAR);
			}
			resolveCardFill(frame) {
				try {
					const scrim = this.doc.defaultView?.getComputedStyle?.(frame)?.getPropertyValue?.("--hs-card-scrim")?.trim();
					if (scrim) {
						if (this.doc.documentElement?.hasAttribute("data-hs-wallpaper")) return "linear-gradient(var(--hs-card-scrim), var(--hs-card-scrim)), var(--hs-wall-solid, var(--dsw-specific-sidebar-fill))";
						return scrim;
					}
				} catch {}
				return "var(--dsw-alias-bg-base)";
			}
			cleanRightCol(rightCol, rightPanel) {
				if (rightCol) {
					rightCol.removeAttribute(RIGHT_OPENING_ATTR);
					rightCol.removeAttribute(RIGHT_CLOSING_ATTR);
					rightCol.removeAttribute(RIGHT_CLOSING_FS_ATTR);
					rightCol.style.removeProperty("width");
					rightCol.style.removeProperty("z-index");
				}
				if (rightPanel && rightPanel.hasAttribute("data-dsh-sp-panel-lock")) {
					const prevW = rightPanel.getAttribute("data-dsh-sp-prev-w") ?? "";
					const prevMaxW = rightPanel.getAttribute("data-dsh-sp-prev-mw") ?? "";
					rightPanel.removeAttribute("data-dsh-sp-panel-lock");
					rightPanel.removeAttribute("data-dsh-sp-prev-w");
					rightPanel.removeAttribute("data-dsh-sp-prev-mw");
					if (prevW) rightPanel.style.width = prevW;
					else rightPanel.style.removeProperty("width");
					if (prevMaxW) rightPanel.style.maxWidth = prevMaxW;
					else rightPanel.style.removeProperty("max-width");
				}
			}
			launch(frame, el, keyframes, duration, onDone, easing = SHELL_EASING, reducedKeyframes) {
				if (!el || this.disposed) {
					onDone?.(false);
					return;
				}
				this.activeFlights += 1;
				frame.setAttribute(FLIGHT_ATTR, "");
				this.animatedEls.add(el);
				let decremented = false;
				const finish = (cancelled) => {
					if (decremented) return;
					decremented = true;
					this.animatedEls.delete(el);
					this.activeFlights = Math.max(0, this.activeFlights - 1);
					onDone?.(cancelled);
					if (this.activeFlights === 0 && !this.disposed) {
						frame.removeAttribute(FLIGHT_ATTR);
						if (!cancelled) this.onSettled?.();
					}
				};
				if (!runCompositorFlip(el, {
					keyframes,
					duration,
					easing,
					reducedMotionKeyframes: reducedKeyframes,
					onFinish: finish
				}).active) finish(false);
			}
			/**
			* 执行离散布局切换的合成层 FLIP 编排（假定调用前已采集 `first` 并已取消上一轮未完飞行）。
			*/
			runTransition(frame, prev, curr, first, fallbackSidebarW, fallbackRightW) {
				if (this.disposed) return;
				this.syncRestingAttributes(frame, curr);
				if (prefersReducedMotion(this.doc) || Boolean(this.doc.documentElement?.hasAttribute("data-dsh-reduce-motion"))) {
					this.syncRestingAttributes(frame, curr);
					return;
				}
				const sessionSwitched = prev.activeSessionId !== null && curr.activeSessionId !== null && prev.activeSessionId !== curr.activeSessionId;
				const panelSwitched = prev.globalPanel !== curr.globalPanel;
				const rightCol = findRightCol(frame);
				const centerCol = findCenterCol(frame, rightCol);
				const sidebarCol = findSidebarCol(frame, centerCol);
				const rightPanel = findActiveRightPanel(frame);
				preSyncConversationColumnWidth(centerCol, this.doc);
				const gap = curr.insetCard ? 6 : 0;
				const cardSep = curr.insetCard ? .5 : 0;
				if (!curr.rightCollapsed && prev.rightFullscreen && curr.rightFullscreen && prev.sidebarCollapsed !== curr.sidebarCollapsed && !curr.sidebarDrawer && sidebarCol) {
					frame.setAttribute(FS_SETTLED_ATTR, "");
					let fsLeftDur = 280;
					if (curr.sidebarCollapsed) {
						const sw = Math.max(180, Math.round(prev.sidebarWidth || fallbackSidebarW));
						const liveRight = isVisibleRect(first.sidebarRect) ? first.sidebarRect.right : sw;
						const startTx = Math.min(0, roundPx(liveRight - sw));
						fsLeftDur = scaleFlightDuration(280, Math.abs(-sw - startTx), sw);
						sidebarCol.setAttribute(LEFT_CLOSING_ATTR, "");
						sidebarCol.style.width = `${sw}px`;
						sidebarCol.style.setProperty(LEFT_CLOSE_W_VAR, `${sw}px`);
						sidebarCol.style.zIndex = "42";
						this.launch(frame, sidebarCol, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: `translate3d(${-sw}px, 0, 0)` }], fsLeftDur, () => this.cleanSidebarCol(sidebarCol));
					} else {
						const sw = Math.max(180, Math.round(curr.sidebarWidth || fallbackSidebarW));
						const liveRight = first.leftWasClosing && isVisibleRect(first.sidebarRect) ? first.sidebarRect.right : 0;
						const startTx = Math.min(0, roundPx(liveRight - sw));
						fsLeftDur = scaleFlightDuration(320, Math.abs(startTx), sw);
						frame.setAttribute(FS_LEFT_EXPANDING_ATTR, "");
						sidebarCol.setAttribute(LEFT_EXPANDING_ATTR, "");
						sidebarCol.style.zIndex = "42";
						this.launch(frame, sidebarCol, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], fsLeftDur, () => {
							frame.removeAttribute(FS_LEFT_EXPANDING_ATTR);
							this.cleanSidebarCol(sidebarCol);
						});
						const innerRoot = sidebarCol.firstElementChild;
						if (isHtmlEl(innerRoot)) {
							const startOpacity = first.leftWasClosing ? Number(first.sidebarInnerOpacity.toFixed(3)) : .84;
							this.launch(frame, innerRoot, [{ opacity: startOpacity }, { opacity: 1 }], fsLeftDur);
						}
					}
					this.flipRightPanelInners(frame, rightPanel, first, fsLeftDur);
					this.animateLeadingSeat(frame, curr.sidebarCollapsed, fsLeftDur);
					return;
				}
				if (sessionSwitched || panelSwitched) {
					if (curr.sidebarCollapsed === prev.sidebarCollapsed) {
						this.syncRestingAttributes(frame, curr);
						return;
					}
				}
				if (!prev.rightCollapsed && !curr.rightCollapsed && prev.rightFullscreen !== curr.rightFullscreen && !sessionSwitched) {
					const winW = curr.viewportWidth || this.doc.defaultView?.innerWidth || 1440;
					const activeLeftW = curr.sidebarCollapsed ? 0 : curr.sidebarWidth;
					if (curr.rightFullscreen) {
						frame.removeAttribute(FS_SETTLED_ATTR);
						const prevVisibleLeft = first.fsWasExiting && isVisibleRect(first.rightPanelRect) ? first.rightPanelRect.left : isVisibleRect(first.rightColRect) && first.rightColRect.width > 4 ? first.rightColRect.left : isVisibleRect(first.rightPanelRect) ? first.rightPanelRect.left + gap : winW - Math.max(240, prev.rightWidth || fallbackRightW);
						const deltaX = Math.max(0, roundPx(prevVisibleLeft - activeLeftW));
						const fullSpan = Math.max(1, winW - activeLeftW - Math.max(240, prev.rightWidth || fallbackRightW));
						const modeDur = scaleFlightDuration(340, deltaX, fullSpan);
						const ratio = Math.min(1, Math.max(0, deltaX / fullSpan));
						if (rightPanel && deltaX > 4) {
							const stripChrome = rightPanel.querySelector("[data-dockkit-strip-chrome]");
							this.launch(frame, rightPanel, [{ transform: `translate3d(${deltaX}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], modeDur, (cancelled) => {
								if (!cancelled && !this.disposed && frame.hasAttribute("data-rightbar-fullscreen")) frame.setAttribute(FS_SETTLED_ATTR, "");
							});
							if (stripChrome) this.launch(frame, stripChrome, [{ transform: `translate3d(${-deltaX}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], modeDur);
							this.parallaxCenterUnderFullscreen(frame, centerCol, roundPx(-40 * (1 - ratio)), -40, modeDur);
						} else frame.setAttribute(FS_SETTLED_ATTR, "");
					} else {
						frame.removeAttribute(FS_SETTLED_ATTR);
						const lastRightColRect = readRect(rightCol);
						const startLeft = isVisibleRect(first.rightPanelRect) ? Math.max(activeLeftW, roundPx(first.rightPanelRect.left)) : activeLeftW;
						const rw = Math.max(240, Math.round(curr.rightWidth || fallbackRightW));
						const splitLeft = isVisibleRect(lastRightColRect) && lastRightColRect.width > 4 ? roundPx(lastRightColRect.left) : Math.max(startLeft, Math.round(winW - rw));
						const colRight = isVisibleRect(lastRightColRect) && lastRightColRect.width > 4 ? roundPx(lastRightColRect.right) : winW - gap;
						const deltaX = Math.max(0, roundPx(splitLeft - startLeft));
						const lockedW = Math.max(240, Math.round(colRight - startLeft));
						const fullSpan = Math.max(1, splitLeft - activeLeftW);
						const modeDur = scaleFlightDuration(320, deltaX, fullSpan);
						const ratio = Math.min(1, Math.max(0, deltaX / fullSpan));
						if (rightCol && rightPanel && deltaX > 4) {
							const stripChrome = rightPanel.querySelector("[data-dockkit-strip-chrome]");
							frame.setAttribute(FS_EXITING_ATTR, "");
							rightCol.style.width = `${lockedW}px`;
							this.lockPanelWidth(rightPanel, `${lockedW}px`, `${lockedW}px`);
							this.launch(frame, rightPanel, [{ transform: "translate3d(0px, 0, 0)" }, { transform: `translate3d(${deltaX}px, 0, 0)` }], modeDur, () => {
								frame.removeAttribute(FS_EXITING_ATTR);
								this.cleanRightCol(rightCol, rightPanel);
							});
							if (stripChrome) this.launch(frame, stripChrome, [{ transform: "translate3d(0px, 0, 0)" }, { transform: `translate3d(${-deltaX}px, 0, 0)` }], modeDur);
							this.parallaxCenterUnderFullscreen(frame, centerCol, roundPx(-40 * ratio), 0, modeDur);
						} else frame.removeAttribute(FS_EXITING_ATTR);
					}
					return;
				}
				let centerDuration = 320;
				let shouldFlipCenter = false;
				if (prev.sidebarCollapsed !== curr.sidebarCollapsed && !curr.sidebarDrawer && !prev.sidebarDrawer && sidebarCol) {
					const lastCenterRect = readRect(centerCol);
					if (curr.sidebarCollapsed) {
						const sw = Math.max(180, Math.round(prev.sidebarWidth || fallbackSidebarW));
						const startBorderX = isVisibleRect(first.sidebarRect) ? first.sidebarRect.right + cardSep : first.centerRect?.left ?? sw + cardSep;
						const endBorderX = lastCenterRect?.left ?? gap;
						const startTx = roundPx(startBorderX - (sw + cardSep));
						const endTx = roundPx(endBorderX - (sw + cardSep));
						const fullSpan = Math.max(1, sw - gap + cardSep);
						const leftDur = scaleFlightDuration(280, Math.abs(endTx - startTx), fullSpan);
						sidebarCol.setAttribute(LEFT_CLOSING_ATTR, "");
						sidebarCol.style.width = `${sw}px`;
						sidebarCol.style.setProperty(LEFT_CLOSE_W_VAR, `${sw}px`);
						this.launch(frame, sidebarCol, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: `translate3d(${endTx}px, 0, 0)` }], leftDur, () => this.cleanSidebarCol(sidebarCol));
						const innerRoot = sidebarCol.firstElementChild;
						if (isHtmlEl(innerRoot)) {
							const startOp = first.leftWasClosing ? Number(first.sidebarInnerOpacity.toFixed(3)) : 1;
							this.launch(frame, innerRoot, [
								{
									opacity: startOp,
									offset: 0,
									easing: "linear"
								},
								{
									opacity: startOp,
									offset: .35,
									easing: "ease-out"
								},
								{
									opacity: 0,
									offset: 1
								}
							], leftDur, void 0, "linear");
						}
						this.animateLeadingSeat(frame, true, leftDur);
						centerDuration = leftDur;
						shouldFlipCenter = true;
					} else {
						const sw = Math.max(180, Math.round(curr.sidebarWidth || fallbackSidebarW));
						const startBorderX = first.leftWasClosing && isVisibleRect(first.sidebarRect) ? first.sidebarRect.right + cardSep : first.centerRect?.left ?? gap;
						const endBorderX = lastCenterRect?.left ?? sw + cardSep;
						const deltaL = Math.max(0, roundPx(endBorderX - startBorderX));
						const leftDur = scaleFlightDuration(320, deltaL, Math.max(1, sw - gap + cardSep));
						if (deltaL > 2) {
							sidebarCol.setAttribute(LEFT_EXPANDING_ATTR, "");
							if (centerCol) {
								const scroller = centerCol.querySelector("[data-conversation-scroll]");
								let basePadL = 0;
								if (scroller) try {
									basePadL = Number.parseFloat(this.doc.defaultView?.getComputedStyle?.(scroller)?.paddingLeft || "0") || 0;
								} catch {
									basePadL = 0;
								}
								centerCol.setAttribute(LEFT_EXPANDING_ATTR, "");
								centerCol.style.setProperty(LEFT_DELTA_VAR, `${deltaL}px`);
								centerCol.style.setProperty(SCROLL_PAD_L_VAR, `${roundPx(basePadL)}px`);
								centerCol.style.setProperty(CARD_BG_VAR, this.resolveCardFill(frame));
							}
							this.launch(frame, sidebarCol, [{ transform: `translate3d(${-deltaL}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], leftDur, () => {
								this.cleanSidebarCol(sidebarCol);
								if (centerCol) {
									centerCol.removeAttribute(LEFT_EXPANDING_ATTR);
									centerCol.style.removeProperty(LEFT_DELTA_VAR);
									centerCol.style.removeProperty(SCROLL_PAD_L_VAR);
									centerCol.style.removeProperty(CARD_BG_VAR);
								}
							});
							const innerRoot = sidebarCol.firstElementChild;
							if (isHtmlEl(innerRoot)) {
								const startOpacity = first.leftWasClosing ? Number(first.sidebarInnerOpacity.toFixed(3)) : .84;
								this.launch(frame, innerRoot, [{ opacity: startOpacity }, { opacity: 1 }], leftDur);
							}
						}
						centerDuration = leftDur;
						shouldFlipCenter = true;
					}
				}
				if (prev.rightCollapsed !== curr.rightCollapsed && !sessionSwitched) {
					const winW = curr.viewportWidth || this.doc.defaultView?.innerWidth || 1440;
					if (!curr.rightCollapsed) {
						if (curr.rightFullscreen) {
							frame.removeAttribute(FS_SETTLED_ATTR);
							const activeLeftW = curr.sidebarCollapsed ? 0 : curr.sidebarWidth;
							const targetW = Math.max(240, Math.round(winW - activeLeftW));
							const startTx = first.rightWasClosing && isVisibleRect(first.rightPanelRect) ? Math.max(0, Math.round(first.rightPanelRect.left - activeLeftW)) : targetW;
							const rightDur = scaleFlightDuration(340, startTx, targetW);
							const ratio = Math.min(1, Math.max(0, startTx / targetW));
							if (rightPanel) {
								this.launch(frame, rightPanel, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], rightDur, (cancelled) => {
									if (!cancelled && !this.disposed && frame.hasAttribute("data-rightbar-fullscreen")) frame.setAttribute(FS_SETTLED_ATTR, "");
								});
								this.parallaxCenterUnderFullscreen(frame, centerCol, roundPx(-40 * (1 - ratio)), -40, rightDur);
							}
						} else if (rightCol && rightPanel) {
							const rw = Math.max(240, Math.round(curr.rightWidth || fallbackRightW));
							const rightBoxW = Math.max(180, rw - gap);
							const lastRightColRect = readRect(rightCol);
							const lastPanelRect = readRect(rightPanel);
							const colRight = lastRightColRect?.right ?? winW - gap;
							const panelRestLeft = lastPanelRect?.left ?? colRight - rw;
							const startTx = first.rightWasClosing && isVisibleRect(first.rightPanelRect) && first.rightPanelRect.left < colRight - 1 ? Math.max(0, Math.min(rw, Math.round(first.rightPanelRect.left - panelRestLeft))) : Math.max(rightBoxW, Math.round(colRight - panelRestLeft));
							const rightDur = scaleFlightDuration(340, startTx, rightBoxW);
							rightCol.setAttribute(RIGHT_OPENING_ATTR, "");
							if (centerCol) {
								const scroller = centerCol.querySelector("[data-conversation-scroll]");
								let basePadR = 0;
								if (scroller) try {
									basePadR = Number.parseFloat(this.doc.defaultView?.getComputedStyle?.(scroller)?.paddingRight || "0") || 0;
								} catch {
									basePadR = 0;
								}
								centerCol.setAttribute(RIGHT_OPENING_ATTR, "");
								centerCol.style.setProperty(RIGHT_DELTA_VAR, `${rightBoxW}px`);
								centerCol.style.setProperty(SCROLL_PAD_R_VAR, `${roundPx(basePadR)}px`);
								centerCol.style.setProperty(CARD_BG_VAR, this.resolveCardFill(frame));
							}
							this.launch(frame, rightPanel, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], rightDur, () => {
								rightCol.removeAttribute(RIGHT_OPENING_ATTR);
								if (centerCol) {
									centerCol.removeAttribute(RIGHT_OPENING_ATTR);
									centerCol.style.removeProperty(RIGHT_DELTA_VAR);
									centerCol.style.removeProperty(SCROLL_PAD_R_VAR);
									centerCol.style.removeProperty(CARD_BG_VAR);
								}
							});
							centerDuration = shouldFlipCenter ? Math.max(centerDuration, rightDur) : rightDur;
							shouldFlipCenter = true;
						}
					} else {
						frame.removeAttribute(FS_SETTLED_ATTR);
						if (prev.rightFullscreen && rightCol && rightPanel) {
							const activeLeftW = curr.sidebarCollapsed ? 0 : curr.sidebarWidth;
							const fsW = Math.max(240, Math.round(winW - activeLeftW));
							const livePanelLeft = isVisibleRect(first.rightPanelRect) ? first.rightPanelRect.left : activeLeftW;
							const startTx = Math.max(0, Math.round(livePanelLeft - activeLeftW));
							const rightDur = scaleFlightDuration(300, Math.max(0, fsW + 2 - startTx), fsW + 2);
							const ratio = Math.min(1, Math.max(0, (fsW + 2 - startTx) / (fsW + 2)));
							rightCol.setAttribute(RIGHT_CLOSING_ATTR, "");
							rightCol.setAttribute(RIGHT_CLOSING_FS_ATTR, "");
							rightCol.style.width = `${fsW}px`;
							this.lockPanelWidth(rightPanel, `${fsW}px`, `${fsW}px`);
							this.launch(frame, rightPanel, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: `translate3d(${fsW + 2}px, 0, 0)` }], rightDur, () => this.cleanRightCol(rightCol, rightPanel));
							this.parallaxCenterUnderFullscreen(frame, centerCol, roundPx(-40 * ratio), 0, rightDur);
						} else if (rightCol && rightPanel) {
							const rw = Math.max(240, Math.round(prev.rightWidth || fallbackRightW));
							const rightBoxW = Math.max(180, rw - gap);
							rightCol.setAttribute(RIGHT_CLOSING_ATTR, "");
							rightCol.style.width = `${rightBoxW}px`;
							this.lockPanelWidth(rightPanel, `${rw}px`);
							const closeColRect = readRect(rightCol);
							const basePanelRect = readRect(rightPanel);
							const colRight = closeColRect?.right ?? winW - gap;
							const panelBaseLeft = basePanelRect?.left ?? colRight - rw;
							const startTx = isVisibleRect(first.rightPanelRect) ? Math.max(0, Math.min(rw, Math.round(first.rightPanelRect.left - panelBaseLeft))) : 0;
							const endTx = Math.max(rw, Math.ceil(colRight - panelBaseLeft)) + 2;
							const rightDur = scaleFlightDuration(300, Math.max(0, endTx - startTx), endTx);
							this.launch(frame, rightPanel, [{ transform: `translate3d(${startTx}px, 0, 0)` }, { transform: `translate3d(${endTx}px, 0, 0)` }], rightDur, () => this.cleanRightCol(rightCol, rightPanel));
							centerDuration = shouldFlipCenter ? Math.max(centerDuration, rightDur) : rightDur;
							shouldFlipCenter = true;
						}
					}
				}
				if (shouldFlipCenter && centerCol) this.flipCenterSubtrees(frame, centerCol, first, centerDuration);
			}
			lockPanelWidth(panel, width, maxWidth) {
				if (!panel.hasAttribute("data-dsh-sp-panel-lock")) {
					panel.setAttribute("data-dsh-sp-panel-lock", "");
					panel.setAttribute("data-dsh-sp-prev-w", panel.style.width || "");
					panel.setAttribute("data-dsh-sp-prev-mw", panel.style.maxWidth || "");
				}
				panel.style.width = width;
				if (maxWidth !== void 0) panel.style.maxWidth = maxWidth;
			}
			animateLeadingSeat(frame, appearing, duration = 280) {
				if (!appearing) return;
				const leading = frame.querySelector(":scope > [data-shell-leading]");
				if (!leading) return;
				this.launch(frame, leading, [{
					opacity: 0,
					transform: "translate3d(-8px, 0, 0)"
				}, {
					opacity: 1,
					transform: "translate3d(0px, 0, 0)"
				}], duration);
			}
			parallaxCenterUnderFullscreen(frame, centerCol, fromX, toX, duration) {
				if (!centerCol) return;
				const chatFlow = findChatFlowTarget(centerCol);
				if (chatFlow) this.launch(frame, chatFlow, [{ transform: `translate3d(${fromX}px, 0, 0)` }, { transform: `translate3d(${toX}px, 0, 0)` }], duration);
				for (const child of findComposerChildren(centerCol)) this.launch(frame, child, [{ transform: `translate3d(${fromX}px, 0, 0)` }, { transform: `translate3d(${toX}px, 0, 0)` }], duration);
			}
			flipRightPanelInners(frame, rightPanel, first, duration) {
				const { stripTabs, addTabBtn, paneBody, isCenteredGuide } = findRightInnerTargets(rightPanel);
				if (stripTabs && isVisibleRect(first.rightStripTabsRect)) {
					const last = readRect(stripTabs);
					if (isVisibleRect(last)) {
						const dx = roundPx(first.rightStripTabsRect.left - last.left);
						if (Math.abs(dx) > 1.5) {
							this.launch(frame, stripTabs, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
							if (addTabBtn) this.launch(frame, addTabBtn, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
						}
					}
				}
				if (paneBody && isVisibleRect(first.rightPaneBodyRect)) {
					const last = readRect(paneBody);
					if (isVisibleRect(last)) {
						const dx = isCenteredGuide ? roundPx(centerX(first.rightPaneBodyRect) - centerX(last)) : roundPx(first.rightPaneBodyRect.left - last.left);
						if (Math.abs(dx) > 1.5) this.launch(frame, paneBody, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
					}
				}
			}
			flipCenterSubtrees(frame, centerCol, first, duration) {
				const hdr = findHeaderElements(centerCol);
				this.flipElementLeft(frame, hdr.title, first.headerTitleRect, duration);
				this.flipElementLeft(frame, hdr.tabs, first.headerTabsRect, duration);
				this.flipElementLeft(frame, hdr.actions, first.headerActionsRect, duration);
				this.flipElementLeft(frame, hdr.utils, first.headerUtilsRect, duration);
				if (hdr.corner) {
					if (isVisibleRect(readRect(hdr.corner))) if (isVisibleRect(first.headerCornerRect)) this.flipElementLeft(frame, hdr.corner, first.headerCornerRect, duration);
					else this.launch(frame, hdr.corner, [{
						opacity: 0,
						transform: "translate3d(8px, 0, 0)"
					}, {
						opacity: 1,
						transform: "translate3d(0px, 0, 0)"
					}], duration);
				}
				const chatFlow = findChatFlowTarget(centerCol);
				if (chatFlow && isVisibleRect(first.chatFlowRect)) {
					const lastChat = readRect(chatFlow);
					if (isVisibleRect(lastChat)) {
						const dx = Math.abs(first.chatFlowRect.width - lastChat.width) <= 2 ? roundPx(centerX(first.chatFlowRect) - centerX(lastChat)) : roundPx(first.chatFlowRect.left - lastChat.left);
						if (Math.abs(dx) > 1.5) this.launch(frame, chatFlow, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
					}
				}
				const composerCard = findComposerCard(centerCol);
				const composerChildren = findComposerChildren(centerCol);
				if (composerCard && composerChildren.length > 0 && isVisibleRect(first.composerCardRect)) {
					const lastCard = readRect(composerCard);
					if (isVisibleRect(lastCard)) {
						const dx = Math.abs(first.composerCardRect.width - lastCard.width) <= 2 ? roundPx(centerX(first.composerCardRect) - centerX(lastCard)) : roundPx(first.composerCardRect.left - lastCard.left);
						if (Math.abs(dx) > 1.5) for (const child of composerChildren) this.launch(frame, child, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
					}
				}
				const turnRail = findTurnRailNav(centerCol);
				const railTarget = isHtmlEl(turnRail?.parentElement) ? turnRail.parentElement : turnRail;
				if (turnRail && railTarget) {
					const lastRail = readRect(turnRail);
					if (isVisibleRect(lastRail)) if (isVisibleRect(first.turnRailRect)) {
						const dx = roundPx(first.turnRailRect.left - lastRail.left);
						if (Math.abs(dx) > 1.5) this.launch(frame, railTarget, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
					} else this.launch(frame, railTarget, [
						{
							opacity: 0,
							transform: "translate3d(-8px, 0, 0)",
							offset: 0,
							easing: "linear"
						},
						{
							opacity: 0,
							transform: "translate3d(-8px, 0, 0)",
							offset: .35,
							easing: SHELL_EASING
						},
						{
							opacity: 1,
							transform: "translate3d(0px, 0, 0)",
							offset: 1
						}
					], duration, void 0, "linear");
				}
				const toBottomBtn = findToBottomButton(centerCol);
				if (toBottomBtn && isVisibleRect(first.toBottomRect)) {
					const lastBtn = readRect(toBottomBtn);
					if (isVisibleRect(lastBtn)) {
						const dx = roundPx(first.toBottomRect.left - lastBtn.left);
						if (Math.abs(dx) > 1.5) this.launch(frame, toBottomBtn, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
					}
				}
				const infoPanel = findPinnedInfoPanel(this.doc);
				const infoRect = readRect(infoPanel);
				if (infoPanel && isVisibleRect(infoRect) && !first.infoPanelVisible) this.launch(frame, infoPanel, [
					{
						opacity: 0,
						transform: "translate3d(16px, 0, 0)",
						offset: 0,
						easing: "linear"
					},
					{
						opacity: 0,
						transform: "translate3d(12px, 0, 0)",
						offset: .32,
						easing: SHELL_EASING
					},
					{
						opacity: 1,
						transform: "translate3d(0px, 0, 0)",
						offset: 1
					}
				], duration, void 0, "linear");
			}
			flipElementLeft(frame, el, firstRect, duration) {
				if (!el || !isVisibleRect(firstRect)) return;
				const lastRect = readRect(el);
				if (!isVisibleRect(lastRect)) return;
				const dx = roundPx(firstRect.left - lastRect.left);
				if (Math.abs(dx) <= 1.5) return;
				this.launch(frame, el, [{ transform: `translate3d(${dx}px, 0, 0)` }, { transform: "translate3d(0px, 0, 0)" }], duration);
			}
		};
		//#endregion
		//#region src/client/index.ts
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
		const STYLE_ID = "@kewen/dsh-sidebar-plus";
		/** 插件自定义 CSS 变量（写入 documentElement） */
		const WIDTH_VAR = "--dsh-active-sidebar-width";
		/** 启用 macOS 壳层 GPU 合成层瞬时提交与 WAAPI 动画的根属性 */
		const COMPOSITOR_ATTR = "data-dsh-sp-compositor";
		/** DSH 侧栏初始宽度（与 layoutInfo.sidebar 默认值一致），仅作 JS 写入前的回退 */
		const DSH_SIDEBAR_DEFAULT_PX = 280;
		const DSH_RIGHTBAR_DEFAULT_PX = 480;
		/** 捕获态预快照有效时间窗（毫秒）：覆盖真实点击/快捷键，超时则使用稳态缓存快照 */
		const INPUT_CAPTURE_TTL_MS = 180;
		const SEL = {
			frame: ":has(> [data-shell-overlay])",
			overlay: "[data-shell-overlay]",
			sidebar: ":has(+ * + [data-rightbar-col])",
			center: ":has(+ [data-rightbar-col])",
			rightCol: "[data-rightbar-col]",
			leading: "[data-shell-leading]",
			session: "[data-sidebar-right-session]:not([hidden])",
			panel: "[data-sidebar-right-panel=\"fullscreen\"]",
			anyPanel: "[data-sidebar-right-panel]"
		};
		const STRIP_INLINE_START_EXPANDED_PX = 10;
		const LEADING_LAYER_OVER_FULLSCREEN = 41;
		const D = "[data-platform=\"darwin\"]";
		const F = `${D} ${SEL.frame}`;
		const P = `${SEL.session} ${SEL.panel}`;
		const COL0 = "[data-dockkit-host=\"dock\"][data-dockkit-column=\"0\"]";
		const COMP = `html${D}[${COMPOSITOR_ATTR}]`;
		const CF = `${COMP} ${SEL.frame}`;
		const SIDEBAR_PLUS_CSS = `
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
`;
		function injectSidebarPlusStyles() {
			return injectPluginStyles(STYLE_ID, SIDEBAR_PLUS_CSS);
		}
		/** 解析 `280px minmax(...) minmax(...)` 的第一列，失败返回 null */
		function parseSidebarColumn(gridTemplateColumns) {
			const match = /^\s*(\d+(?:\.\d+)?)px\b/.exec(gridTemplateColumns);
			return match ? Number(match[1]) : null;
		}
		/** 解析 `... minmax(0px, 648px)` 或 `... 648px` 的第三列右栏轨道宽度，失败返回 null */
		function parseRightbarColumn(gridTemplateColumns) {
			const minmaxMatch = /minmax\(\s*0(?:px)?\s*,\s*(\d+(?:\.\d+)?)px\s*\)\s*$/.exec(gridTemplateColumns);
			if (minmaxMatch) return Number(minmaxMatch[1]);
			const pxMatch = /\s(\d+(?:\.\d+)?)px\s*$/.exec(gridTemplateColumns);
			return pxMatch ? Number(pxMatch[1]) : null;
		}
		var SidebarWidthSync = class {
			root;
			doc;
			motion;
			frameEl = null;
			lastWidth = null;
			lastNonZeroSidebarWidth = DSH_SIDEBAR_DEFAULT_PX;
			lastNonZeroRightWidth = DSH_RIGHTBAR_DEFAULT_PX;
			prevState = null;
			steadyAnchors = null;
			inputAnchors = null;
			endDrag = null;
			frameObserver = null;
			rootObserver = null;
			probeObserver = null;
			commitSeq = 0;
			pendingPrevState = null;
			pendingFirstAnchors = null;
			listenersAttached = false;
			disposed = false;
			constructor(root, doc) {
				this.root = root;
				this.doc = doc ?? root.ownerDocument ?? document;
				this.motion = new ShellMotionEngine(this.doc, () => {
					if (!this.disposed && this.frameEl?.isConnected) {
						const state = this.readState(this.frameEl);
						this.motion.syncRestingAttributes(this.frameEl, state);
						this.steadyAnchors = captureAnchors(this.frameEl, this.doc);
					}
				});
			}
			getMutationObserver() {
				const winMO = this.doc.defaultView?.MutationObserver;
				if (typeof winMO === "function") return winMO;
				return typeof MutationObserver === "function" ? MutationObserver : null;
			}
			start() {
				const MO = this.getMutationObserver();
				if (!MO) return;
				if (this.isDarwin()) {
					this.root.setAttribute(COMPOSITOR_ATTR, "");
					this.attachInputCapture();
					this.rootObserver = new MO(() => {
						if (this.disposed || !this.frameEl) return;
						const state = this.readState(this.frameEl);
						this.motion.syncRestingAttributes(this.frameEl, state);
					});
					this.rootObserver.observe(this.root, {
						attributes: true,
						attributeFilter: ["data-fullscreen", "data-hs-active"]
					});
				}
				this.bind();
			}
			dispose() {
				this.disposed = true;
				this.commitSeq += 1;
				this.pendingPrevState = null;
				this.pendingFirstAnchors = null;
				this.detachInputCapture();
				this.releaseDrag();
				this.motion.dispose(this.frameEl);
				this.frameObserver?.disconnect();
				this.rootObserver?.disconnect();
				this.probeObserver?.disconnect();
				this.frameObserver = null;
				this.rootObserver = null;
				this.probeObserver = null;
				this.frameEl = null;
				this.prevState = null;
				this.steadyAnchors = null;
				this.inputAnchors = null;
				this.root.removeAttribute(COMPOSITOR_ATTR);
				this.root.style.removeProperty(WIDTH_VAR);
				this.root.style.removeProperty(LAST_SIDEBAR_W_VAR);
			}
			isDarwin() {
				return this.root.getAttribute("data-platform") === "darwin" || this.root.dataset?.platform === "darwin";
			}
			onPreInput = () => {
				if (this.disposed || !this.frameEl || !this.frameEl.isConnected) return;
				if (this.frameEl.hasAttribute("data-dragging")) return;
				this.inputAnchors = captureAnchors(this.frameEl, this.doc);
			};
			attachInputCapture() {
				if (this.listenersAttached) return;
				const win = this.doc.defaultView;
				if (!win || typeof win.addEventListener !== "function") return;
				this.listenersAttached = true;
				win.addEventListener("pointerdown", this.onPreInput, {
					capture: true,
					passive: true
				});
				win.addEventListener("click", this.onPreInput, {
					capture: true,
					passive: true
				});
				win.addEventListener("keydown", this.onPreInput, {
					capture: true,
					passive: true
				});
			}
			detachInputCapture() {
				if (!this.listenersAttached) return;
				this.listenersAttached = false;
				const win = this.doc.defaultView;
				if (!win || typeof win.removeEventListener !== "function") return;
				win.removeEventListener("pointerdown", this.onPreInput, true);
				win.removeEventListener("click", this.onPreInput, true);
				win.removeEventListener("keydown", this.onPreInput, true);
			}
			releaseDrag() {
				if (this.endDrag !== null) {
					const stop = this.endDrag;
					this.endDrag = null;
					stop();
				}
			}
			findFrame() {
				return this.doc.querySelector(SEL.overlay)?.parentElement ?? null;
			}
			readState(frame) {
				const cols = frame.style.gridTemplateColumns;
				const parsedLeft = parseSidebarColumn(cols);
				const parsedRight = parseRightbarColumn(cols);
				const sidebarDrawer = frame.hasAttribute("data-sidebar-drawer");
				const sidebarCollapsed = frame.hasAttribute("data-sidebar-collapsed") || !sidebarDrawer && parsedLeft === 0;
				const rightCollapsed = frame.hasAttribute("data-rightbar-collapsed");
				const rightFullscreen = frame.hasAttribute("data-rightbar-fullscreen");
				const sidebarWidth = parsedLeft !== null ? parsedLeft : sidebarCollapsed ? 0 : this.lastNonZeroSidebarWidth;
				if (sidebarWidth > 0) {
					this.lastNonZeroSidebarWidth = sidebarWidth;
					this.root.style.setProperty(LAST_SIDEBAR_W_VAR, `${Math.round(sidebarWidth)}px`);
				}
				let rightWidth = parsedRight !== null ? parsedRight : 0;
				if (rightWidth <= 0 && !rightCollapsed && !rightFullscreen) {
					const rectW = findRightCol(frame)?.getBoundingClientRect?.().width ?? 0;
					rightWidth = rectW > 0 ? rectW : this.lastNonZeroRightWidth;
				}
				if (rightWidth > 0) this.lastNonZeroRightWidth = rightWidth;
				const frameRectW = frame.getBoundingClientRect?.().width ?? 0;
				const viewportWidth = frameRectW > 0 ? frameRectW : this.doc.defaultView?.innerWidth ?? 0;
				const activeSessionId = frame.querySelector(SEL.session)?.dataset.sidebarRightSession ?? null;
				const globalPanel = frame.querySelector("[data-global-panel]") !== null;
				const sidebarCol = findSidebarCol(frame, findCenterCol(frame, findRightCol(frame)));
				const insetCard = Boolean(sidebarCol?.querySelector(".hs-list-root")) && !this.root.hasAttribute("data-fullscreen");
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
					insetCard
				};
			}
			hasDiscreteToggle(prev, curr) {
				return prev.sidebarCollapsed !== curr.sidebarCollapsed || prev.rightCollapsed !== curr.rightCollapsed || prev.rightFullscreen !== curr.rightFullscreen;
			}
			syncWidthVar(frame) {
				const width = parseSidebarColumn(frame.style.gridTemplateColumns);
				if (width === null || width === this.lastWidth) return;
				this.lastWidth = width;
				this.root.style.setProperty(WIDTH_VAR, `${Math.round(width)}px`);
			}
			sync = () => {
				if (this.disposed || !this.frameEl) return;
				const frame = this.frameEl;
				const dragging = frame.hasAttribute("data-dragging");
				if (dragging) {
					if (this.endDrag === null) this.endDrag = beginGlobalDrag(this.doc);
					this.commitSeq += 1;
					this.pendingPrevState = null;
					this.pendingFirstAnchors = null;
					if (this.motion.isFlying) this.motion.cancelAll(frame);
				} else this.releaseDrag();
				this.syncWidthVar(frame);
				const curr = this.readState(frame);
				const prev = this.pendingPrevState ?? this.prevState;
				this.prevState = curr;
				if (prev === null || dragging) {
					this.motion.syncRestingAttributes(frame, curr);
					if (!dragging) this.steadyAnchors = captureAnchors(frame, this.doc);
					return;
				}
				const viewportResized = prev.viewportWidth > 0 && curr.viewportWidth > 0 && Math.abs(curr.viewportWidth - prev.viewportWidth) > 2;
				if (viewportResized || !this.hasDiscreteToggle(prev, curr)) {
					if (viewportResized && this.motion.isFlying) this.motion.cancelAll(frame);
					this.motion.syncRestingAttributes(frame, curr);
					if (!this.motion.isFlying) this.steadyAnchors = captureAnchors(frame, this.doc);
					return;
				}
				const now = Date.now();
				let first = this.pendingFirstAnchors;
				if (!first) if (this.motion.isFlying) first = this.inputAnchors && now - this.inputAnchors.capturedAt <= INPUT_CAPTURE_TTL_MS ? this.inputAnchors : captureAnchors(frame, this.doc, now);
				else if (this.inputAnchors && now - this.inputAnchors.capturedAt <= INPUT_CAPTURE_TTL_MS) first = this.inputAnchors;
				else first = this.steadyAnchors ?? captureAnchors(frame, this.doc, now);
				this.inputAnchors = null;
				if (this.motion.isFlying) this.motion.cancelAll(frame);
				frame.setAttribute(FLIGHT_ATTR, "");
				this.pendingPrevState = prev;
				this.pendingFirstAnchors = first;
				const seq = ++this.commitSeq;
				queueMicrotask(() => {
					if (this.disposed || seq !== this.commitSeq || !this.frameEl) return;
					const activeFrame = this.frameEl;
					const startPrev = this.pendingPrevState;
					const startFirst = this.pendingFirstAnchors;
					this.pendingPrevState = null;
					this.pendingFirstAnchors = null;
					if (!startPrev || !startFirst) return;
					this.syncWidthVar(activeFrame);
					const finalCurr = this.readState(activeFrame);
					this.prevState = finalCurr;
					if (activeFrame.hasAttribute("data-dragging") || !this.hasDiscreteToggle(startPrev, finalCurr)) {
						activeFrame.removeAttribute(FLIGHT_ATTR);
						this.motion.syncRestingAttributes(activeFrame, finalCurr);
						this.steadyAnchors = captureAnchors(activeFrame, this.doc);
						return;
					}
					this.motion.runTransition(activeFrame, startPrev, finalCurr, startFirst, this.lastNonZeroSidebarWidth, this.lastNonZeroRightWidth);
					if (!this.motion.isFlying) {
						activeFrame.removeAttribute(FLIGHT_ATTR);
						this.steadyAnchors = captureAnchors(activeFrame, this.doc);
					}
				});
			};
			bind = () => {
				if (this.disposed) return;
				const MO = this.getMutationObserver();
				if (!MO) return;
				if (this.frameEl?.isConnected) return;
				const frame = this.findFrame();
				this.frameObserver?.disconnect();
				this.probeObserver?.disconnect();
				this.frameObserver = null;
				this.frameEl = frame;
				this.prevState = null;
				this.steadyAnchors = null;
				this.pendingPrevState = null;
				this.pendingFirstAnchors = null;
				if (!frame) {
					this.releaseDrag();
					this.probeObserver = new MO(this.bind);
					this.probeObserver.observe(this.root, {
						childList: true,
						subtree: true
					});
					return;
				}
				this.frameObserver = new MO(this.sync);
				this.frameObserver.observe(frame, {
					attributes: true,
					attributeFilter: [
						"style",
						"data-dragging",
						"data-sidebar-collapsed",
						"data-sidebar-drawer",
						"data-rightbar-collapsed",
						"data-rightbar-fullscreen"
					]
				});
				this.probeObserver = new MO(this.bind);
				this.probeObserver.observe(frame.parentNode ?? this.root, { childList: true });
				this.sync();
			};
		};
		function setupSidebarWidthSync() {
			if (typeof window === "undefined" || typeof document === "undefined") return () => {};
			const root = document.documentElement;
			if (root.dataset.platform !== "darwin") return () => {};
			const sync = new SidebarWidthSync(root, document);
			sync.start();
			return () => sync.dispose();
		}
		const inject = ["sidebarRight"];
		function apply(ctx) {
			try {
				ctx.effect(() => {
					const cleanupStyles = injectSidebarPlusStyles();
					const cleanupSync = setupSidebarWidthSync();
					return () => {
						cleanupStyles();
						cleanupSync();
					};
				}, "sidebar-plus: core layout effect");
			} catch (e) {
				console.warn("[dsh-sidebar-plus] activation error", e);
			}
		}
		//#endregion
		exports.CARD_ATTR = CARD_ATTR;
		exports.COMPOSITOR_ATTR = COMPOSITOR_ATTR;
		exports.FLIGHT_ATTR = FLIGHT_ATTR;
		exports.FS_EXITING_ATTR = FS_EXITING_ATTR;
		exports.FS_SETTLED_ATTR = FS_SETTLED_ATTR;
		exports.LEFT_CLOSING_ATTR = LEFT_CLOSING_ATTR;
		exports.LEFT_EXPANDING_ATTR = LEFT_EXPANDING_ATTR;
		exports.RIGHT_CLOSING_ATTR = RIGHT_CLOSING_ATTR;
		exports.RIGHT_OPENING_ATTR = RIGHT_OPENING_ATTR;
		exports.SHELL_EASING = SHELL_EASING;
		exports.SIDEBAR_PLUS_CSS = SIDEBAR_PLUS_CSS;
		exports.STYLE_ID = STYLE_ID;
		exports.SidebarWidthSync = SidebarWidthSync;
		exports.WIDTH_VAR = WIDTH_VAR;
		exports.apply = apply;
		exports.inject = inject;
		exports.injectSidebarPlusStyles = injectSidebarPlusStyles;
		exports.parseRightbarColumn = parseRightbarColumn;
		exports.parseSidebarColumn = parseSidebarColumn;
		exports.scaleFlightDuration = scaleFlightDuration;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map
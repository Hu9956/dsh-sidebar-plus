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
			ACTIVE_FLIPS.get(el)?.cancel();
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
		//#region src/client/index.ts
		/**
		* @kewen/dsh-sidebar-plus Client Plugin
		* macOS 三态工作台：分栏伴生 / 宽幅工作台 / 极致沉浸（GPU 合成层 FLIP 升级版）
		*
		* 实现要点：
		* - 选择器只用 DSH 宿主渲染的 data 属性（data-shell-* / data-rightbar-col / data-sidebar-right-*），
		*   不按 CSS Module 类名子串匹配（仅对左侧栏列使用 :first-child:not([data-shell-overlay]) 精准命中）
		* - 侧栏宽度直接取 frame 内联 gridTemplateColumns 的第一列与第三列（宿主 computeColumns 的结果）
		* - 顶栏避让沿用宿主的 --dsh-frame-leading-clearance（窗口化 160px / 原生全屏 84px）
		* - 拖拽侧栏期间通过 @kewen/dsh-ui 的 beginGlobalDrag() 挂载引用计数 html[data-dsh-dragging]，
		*   防止右侧全屏子面板（白板 / 扩展等 iframe）吞噬拖拽指针事件
		* - 开合与三态宽度切换采用「第 0 帧网格一步到位（1 次排版）+ WAAPI 合成层滑行/裁切揭开」，
		*   全屏期间为底层聊天流开启 content-visibility: hidden 彻底免除后台不可见重排
		* - 卸载时还原所有 DOM 副作用（样式 + CSS 变量 + 合成层标记 + 拖拽护盾 + observer）
		*/
		const STYLE_ID = "@kewen/dsh-sidebar-plus";
		/** 插件自定义 CSS 变量（写入 documentElement） */
		const WIDTH_VAR = "--dsh-active-sidebar-width";
		/** 启用右栏/侧栏 GPU 合成层瞬时提交与 WAAPI 动画的根属性 */
		const COMPOSITOR_ATTR = "data-dsh-sp-compositor";
		/** 右栏关闭滑出期间临时脱离 0px 网格轨道的标记 */
		const CLOSING_ATTR = "data-dsh-sp-closing";
		/** 全屏态下收起左侧栏期间临时脱离 0px 网格轨道的标记 */
		const SIDEBAR_CLOSING_ATTR = "data-dsh-sp-sidebar-closing";
		/** DSH 侧栏初始宽度（与 layoutInfo.sidebar 默认值一致），仅作 JS 写入前的回退 */
		const DSH_SIDEBAR_DEFAULT_PX = 280;
		/**
		* 选择器全部锚定宿主 data 属性：
		* - frame：AppFrame 根节点，唯一带 [data-shell-overlay] 直接子节点的元素
		* - center：紧邻 [data-rightbar-col] 之前的列（CenterColumn）
		*/
		const SEL = {
			frame: ":has(> [data-shell-overlay])",
			overlay: "[data-shell-overlay]",
			center: ":has(+ [data-rightbar-col])",
			rightCol: "[data-rightbar-col]",
			leading: "[data-shell-leading]",
			session: "[data-sidebar-right-session]:not([hidden])",
			panel: "[data-sidebar-right-panel=\"fullscreen\"]"
		};
		/** 侧栏展开时 dockkit column-0 的 inline-start（交通灯在侧栏上方，无需避让） */
		const STRIP_INLINE_START_EXPANDED_PX = 10;
		/**
		* 侧栏折叠且右面板全屏时，左上角按钮（宿主 z-index 15）会被 Tab 栏（dock layer 40）盖住。
		* 只在这一状态下抬到 41：高于 Tab 栏，低于浮动窗（float layer 60）。
		*/
		const LEADING_LAYER_OVER_FULLSCREEN = 41;
		const F = `[data-platform="darwin"] ${SEL.frame}`;
		const P = `${SEL.session} ${SEL.panel}`;
		const COL0 = "[data-dockkit-host=\"dock\"][data-dockkit-column=\"0\"]";
		const SIDEBAR_PLUS_CSS = `
/* ========== 0. 全局拖拽防吞指针护盾（与 beginGlobalDrag 联动，独立运行时亦生效） ========== */
html[data-dsh-dragging],
html[data-dsh-dragging] * {
  user-select: none !important;
}
html[data-dsh-dragging] iframe {
  pointer-events: none !important;
}

/* ========== 1. 遮罩与后台免排版：前台活跃会话全屏时隐藏底层聊天流并跳过其后台重排 ========== */
${F}[data-rightbar-fullscreen]:has(${P}) > ${SEL.center} {
  visibility: hidden !important;
  content-visibility: hidden !important;
  contain-intrinsic-size: auto 1000px;
  transition: visibility 0s linear var(--ds-transition-duration-slow, 0.3s) !important;
}

/* ========== 2. 布局：全屏面板让出左侧栏 ========== */
/* 宿主在 darwin 上折叠时侧栏列为 0px，同一条规则覆盖态2 / 态3 */
${F} ${P} {
  max-width: calc(100vw - var(${WIDTH_VAR}, ${DSH_SIDEBAR_DEFAULT_PX}px)) !important;
  transition: max-width var(--ds-transition-duration-slow, 0.3s) var(--dsh-ease-out, var(--ds-ease-in-out, ease-in-out)) !important;
}
/* 拖拽侧栏时宿主关闭了网格过渡，面板同步跟手 */
${F}[data-dragging] ${P} {
  transition: none !important;
}

/* ========== 2b. 合成层 FLIP 接管：压掉主线程 300ms 逐帧列宽重排，第 0 帧一步到位 ========== */
html[${COMPOSITOR_ATTR}] {
  --dsh-sp-close-inset: 6px;
}
html[data-fullscreen][${COMPOSITOR_ATTR}] {
  --dsh-sp-close-inset: 0px;
}
html[${COMPOSITOR_ATTR}] ${F},
html[${COMPOSITOR_ATTR}] ${F} > *,
html[${COMPOSITOR_ATTR}] ${F} ${P},
html[${COMPOSITOR_ATTR}] ${F}[data-rightbar-fullscreen]:has(${P}) > ${SEL.center} {
  transition: none !important;
}
html[${COMPOSITOR_ATTR}] ${F} > ${SEL.rightCol}[${CLOSING_ATTR}] {
  position: absolute !important;
  top: var(--dsh-sp-close-inset, 6px) !important;
  right: var(--dsh-sp-close-inset, 6px) !important;
  bottom: var(--dsh-sp-close-inset, 6px) !important;
  margin: 0 !important;
  border-radius: 0 15px 15px 0; /* dsh-allow-corner */
  corner-shape: round; /* dsh-allow-corner */
  box-shadow: 0 0 0 .5px var(--dsw-alias-border-l3);
  overflow: clip !important;
  z-index: 35 !important;
  pointer-events: none !important;
}
html[data-fullscreen][${COMPOSITOR_ATTR}] ${F} > ${SEL.rightCol}[${CLOSING_ATTR}] {
  border-radius: 0; /* dsh-allow-corner */
  corner-shape: round; /* dsh-allow-corner */
  box-shadow: none;
}
html[${COMPOSITOR_ATTR}] ${F} > [${SIDEBAR_CLOSING_ATTR}] {
  position: absolute !important;
  top: 0 !important;
  left: 0 !important;
  bottom: 0 !important;
  z-index: 42 !important;
  pointer-events: none !important;
}

/* ========== 3. Chrome：dockkit column-0 的 inline-start 避让 ========== */
/* 侧栏展开：交通灯在侧栏上方，无需避让 */
${F}:not([data-sidebar-collapsed]) ${P} ${COL0} {
  --dsh-dockkit-strip-inline-start: ${STRIP_INLINE_START_EXPANDED_PX}px !important;
}
/* 侧栏折叠：让出交通灯 + 左上角按钮。基于宿主避让值（窗口化 160px / 原生全屏 84px），
   再加 Tab 栏原生的 10px 间距：窗口化按钮占 88–164px，单用 160px 会压住 4px */
${F}[data-sidebar-collapsed] ${P} ${COL0} {
  --dsh-dockkit-strip-inline-start: calc(var(--dsh-frame-leading-clearance, 160px) + ${STRIP_INLINE_START_EXPANDED_PX}px) !important;
}

/* ========== 4. 层级：折叠 + 全屏时左上角按钮不被 Tab 栏盖住 ========== */
/* 全屏时宿主 dock layer 为 40；按钮抬到 41，仍低于 float layer 60 */
${F}[data-rightbar-fullscreen]:has(${P}) > ${SEL.leading} {
  z-index: ${LEADING_LAYER_OVER_FULLSCREEN} !important;
}

/* ========== 5. 无障碍 ========== */
@media (prefers-reduced-motion: reduce) {
  ${F} ${P} {
    transition: none !important;
  }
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
		/** 解析第三列（右栏 push 轨道像素宽度），失败返回 null */
		function parseRightbarColumn(gridTemplateColumns) {
			const match = /\s(\d+(?:\.\d+)?)px\s*$/.exec(gridTemplateColumns);
			return match ? Number(match[1]) : null;
		}
		var SidebarWidthSync = class {
			root;
			doc;
			frameEl = null;
			lastWidth = null;
			prevSnap = null;
			lastNonZeroRightWidth = 380;
			lastNonZeroSidebarWidth = DSH_SIDEBAR_DEFAULT_PX;
			endDrag = null;
			/** 监听 frame 的 style、拖拽与开合/三态属性 */
			frameObserver = null;
			/** 已绑定时只看 frame 父节点的直接子节点，未绑定时看整棵树 */
			probeObserver = null;
			animatedTargets = /* @__PURE__ */ new Set();
			disposed = false;
			constructor(root, doc) {
				this.root = root;
				this.doc = doc ?? root.ownerDocument ?? document;
			}
			start() {
				if (typeof MutationObserver === "undefined") return;
				if (this.root.getAttribute("data-platform") === "darwin" || this.root.dataset?.platform === "darwin") this.root.setAttribute(COMPOSITOR_ATTR, "");
				this.bind();
			}
			dispose() {
				this.disposed = true;
				this.releaseDrag();
				this.clearAllFlights();
				this.frameObserver?.disconnect();
				this.probeObserver?.disconnect();
				this.frameObserver = null;
				this.probeObserver = null;
				this.frameEl = null;
				this.prevSnap = null;
				this.root.removeAttribute(COMPOSITOR_ATTR);
				this.root.style.removeProperty(WIDTH_VAR);
			}
			releaseDrag() {
				if (this.endDrag !== null) {
					const stop = this.endDrag;
					this.endDrag = null;
					stop();
				}
			}
			clearRightClosing(rightCol) {
				if (!rightCol) return;
				rightCol.removeAttribute(CLOSING_ATTR);
				rightCol.style.width = "";
				rightCol.style.zIndex = "";
			}
			clearSidebarClosing(sidebarCol) {
				if (!sidebarCol) return;
				sidebarCol.removeAttribute(SIDEBAR_CLOSING_ATTR);
				sidebarCol.style.width = "";
				sidebarCol.style.zIndex = "";
			}
			clearAllFlights() {
				for (const el of this.animatedTargets) cancelCompositorFlip(el);
				this.animatedTargets.clear();
				if (this.frameEl) {
					this.clearRightClosing(this.findRightCol(this.frameEl));
					this.clearSidebarClosing(this.findSidebarCol(this.frameEl));
				}
			}
			trackFlip(el, opts) {
				this.animatedTargets.add(el);
				const userFinish = opts.onFinish;
				runCompositorFlip(el, {
					...opts,
					onFinish: (cancelled) => {
						this.animatedTargets.delete(el);
						userFinish?.(cancelled);
					}
				});
			}
			findFrame() {
				return this.doc.querySelector(SEL.overlay)?.parentElement ?? null;
			}
			findRightCol(frame) {
				return frame.querySelector(`:scope > ${SEL.rightCol}`) ?? null;
			}
			findCenterCol(frame, rightCol) {
				const prev = rightCol?.previousElementSibling;
				return prev ? prev : null;
			}
			findSidebarCol(frame) {
				const first = frame.firstElementChild;
				if (!first) return null;
				if (first.hasAttribute("data-shell-overlay") || first.hasAttribute("data-rightbar-col")) return null;
				return first;
			}
			readSnapshot(frame) {
				const cols = frame.style.gridTemplateColumns;
				const parsedLeft = parseSidebarColumn(cols);
				const parsedRight = parseRightbarColumn(cols);
				const rightCollapsed = frame.hasAttribute("data-rightbar-collapsed");
				const rightFullscreen = frame.hasAttribute("data-rightbar-fullscreen");
				const sidebarCollapsed = frame.hasAttribute("data-sidebar-collapsed") || parsedLeft === 0;
				const sidebarWidth = parsedLeft !== null ? parsedLeft : sidebarCollapsed ? 0 : this.lastNonZeroSidebarWidth;
				if (sidebarWidth > 0) this.lastNonZeroSidebarWidth = sidebarWidth;
				let rightWidth = parsedRight !== null ? parsedRight : 0;
				if (rightWidth <= 0 && !rightCollapsed && !rightFullscreen) {
					const rectW = this.findRightCol(frame)?.getBoundingClientRect?.().width ?? 0;
					rightWidth = rectW > 0 ? rectW : this.lastNonZeroRightWidth;
				}
				if (rightWidth > 0) this.lastNonZeroRightWidth = rightWidth;
				return {
					rightCollapsed,
					rightFullscreen,
					sidebarCollapsed,
					sidebarWidth,
					rightWidth
				};
			}
			animateTransition(frame, prev, curr) {
				const rightCol = this.findRightCol(frame);
				const centerCol = this.findCenterCol(frame, rightCol);
				const chatTarget = centerCol?.querySelector("[data-conversation-scroll]") ?? centerCol;
				const sidebarCol = this.findSidebarCol(frame);
				if (prev.rightCollapsed && !curr.rightCollapsed) {
					this.clearRightClosing(rightCol);
					if (!curr.rightFullscreen && rightCol) {
						const w = Math.max(240, Math.round(curr.rightWidth || this.lastNonZeroRightWidth));
						rightCol.style.zIndex = "35";
						this.trackFlip(rightCol, {
							keyframes: [{ transform: `translate3d(${w + 12}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" }],
							duration: 260,
							onFinish: () => {
								rightCol.style.zIndex = "";
							}
						});
						if (chatTarget) this.trackFlip(chatTarget, {
							keyframes: [{ transform: `translate3d(${Math.round(w * .5)}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" }],
							duration: 260
						});
					} else if (curr.rightFullscreen) {
						const panelEl = frame.querySelector(P);
						if (panelEl) this.trackFlip(panelEl, {
							keyframes: [{
								transform: "translate3d(48px, 0, 0)",
								opacity: 0
							}, {
								transform: "translate3d(0, 0, 0)",
								opacity: 1
							}],
							duration: 240
						});
					}
					return;
				}
				if (!prev.rightCollapsed && curr.rightCollapsed) {
					if (!prev.rightFullscreen && rightCol) {
						const w = Math.max(240, Math.round(prev.rightWidth || this.lastNonZeroRightWidth));
						rightCol.setAttribute(CLOSING_ATTR, "");
						rightCol.style.width = `${w}px`;
						this.trackFlip(rightCol, {
							keyframes: [{
								transform: "translate3d(0, 0, 0)",
								opacity: 1
							}, {
								transform: `translate3d(${w + 16}px, 0, 0)`,
								opacity: .85
							}],
							duration: 220,
							onFinish: () => {
								this.clearRightClosing(rightCol);
							}
						});
						if (chatTarget) this.trackFlip(chatTarget, {
							keyframes: [{ transform: `translate3d(${-Math.round(w * .5)}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" }],
							duration: 220
						});
					}
					return;
				}
				if (!curr.rightCollapsed && !prev.rightFullscreen && curr.rightFullscreen) {
					const panelEl = frame.querySelector(P);
					if (panelEl) {
						const winW = this.doc.defaultView?.innerWidth || 1440;
						const targetW = Math.max(0, winW - (curr.sidebarCollapsed ? 0 : curr.sidebarWidth));
						const prevW = prev.rightWidth || this.lastNonZeroRightWidth;
						const deltaW = Math.max(0, Math.round(targetW - prevW));
						if (deltaW > 8) this.trackFlip(panelEl, {
							keyframes: [{ clipPath: `inset(6px 6px 6px ${deltaW}px round 0px 15px 15px 0px)` }, { clipPath: "inset(0px 0px 0px 0px round 0px)" }],
							duration: 240
						});
					}
					return;
				}
				if (!curr.rightCollapsed && prev.rightFullscreen && !curr.rightFullscreen) {
					if (rightCol) this.trackFlip(rightCol, {
						keyframes: [{
							transform: "translate3d(-20px, 0, 0)",
							opacity: .88
						}, {
							transform: "translate3d(0, 0, 0)",
							opacity: 1
						}],
						duration: 180
					});
					if (chatTarget) this.trackFlip(chatTarget, {
						keyframes: [{ transform: "translate3d(-24px, 0, 0)" }, { transform: "translate3d(0, 0, 0)" }],
						duration: 180
					});
					return;
				}
				if (!curr.rightCollapsed && curr.rightFullscreen && prev.sidebarCollapsed !== curr.sidebarCollapsed && sidebarCol) if (curr.sidebarCollapsed) {
					const sw = Math.max(180, Math.round(prev.sidebarWidth || this.lastNonZeroSidebarWidth));
					sidebarCol.setAttribute(SIDEBAR_CLOSING_ATTR, "");
					sidebarCol.style.width = `${sw}px`;
					this.trackFlip(sidebarCol, {
						keyframes: [{ transform: "translate3d(0, 0, 0)" }, { transform: `translate3d(${-sw}px, 0, 0)` }],
						duration: 220,
						onFinish: () => {
							this.clearSidebarClosing(sidebarCol);
						}
					});
				} else {
					this.clearSidebarClosing(sidebarCol);
					const sw = Math.max(180, Math.round(curr.sidebarWidth || this.lastNonZeroSidebarWidth));
					sidebarCol.style.zIndex = "42";
					this.trackFlip(sidebarCol, {
						keyframes: [{ transform: `translate3d(${-sw}px, 0, 0)` }, { transform: "translate3d(0, 0, 0)" }],
						duration: 240,
						onFinish: () => {
							sidebarCol.style.zIndex = "";
						}
					});
				}
			}
			sync = () => {
				if (this.disposed || !this.frameEl) return;
				const frame = this.frameEl;
				const dragging = frame.hasAttribute("data-dragging");
				if (dragging) {
					if (this.endDrag === null) this.endDrag = beginGlobalDrag(this.doc);
				} else this.releaseDrag();
				const width = parseSidebarColumn(frame.style.gridTemplateColumns);
				if (width !== null && width !== this.lastWidth) {
					this.lastWidth = width;
					this.root.style.setProperty(WIDTH_VAR, `${Math.round(width)}px`);
				}
				const curr = this.readSnapshot(frame);
				const prev = this.prevSnap;
				this.prevSnap = curr;
				if (prev !== null && !dragging && !prefersReducedMotion(this.doc)) this.animateTransition(frame, prev, curr);
			};
			bind = () => {
				if (this.disposed) return;
				if (this.frameEl?.isConnected) return;
				const frame = this.findFrame();
				this.frameObserver?.disconnect();
				this.probeObserver?.disconnect();
				this.frameObserver = null;
				this.frameEl = frame;
				this.prevSnap = null;
				if (!frame) {
					this.releaseDrag();
					this.probeObserver = new MutationObserver(this.bind);
					this.probeObserver.observe(this.root, {
						childList: true,
						subtree: true
					});
					return;
				}
				this.frameObserver = new MutationObserver(this.sync);
				this.frameObserver.observe(frame, {
					attributes: true,
					attributeFilter: [
						"style",
						"data-dragging",
						"data-rightbar-collapsed",
						"data-rightbar-fullscreen",
						"data-sidebar-collapsed"
					]
				});
				this.probeObserver = new MutationObserver(this.bind);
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
		exports.CLOSING_ATTR = CLOSING_ATTR;
		exports.COMPOSITOR_ATTR = COMPOSITOR_ATTR;
		exports.SIDEBAR_CLOSING_ATTR = SIDEBAR_CLOSING_ATTR;
		exports.SIDEBAR_PLUS_CSS = SIDEBAR_PLUS_CSS;
		exports.STYLE_ID = STYLE_ID;
		exports.SidebarWidthSync = SidebarWidthSync;
		exports.WIDTH_VAR = WIDTH_VAR;
		exports.apply = apply;
		exports.inject = inject;
		exports.injectSidebarPlusStyles = injectSidebarPlusStyles;
		exports.parseRightbarColumn = parseRightbarColumn;
		exports.parseSidebarColumn = parseSidebarColumn;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map
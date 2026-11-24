# @kewen/dsh-sidebar-plus

**DSH 侧栏 Plus（macOS GPU 合成层三栏动效与渐进式全屏三态工作台）**

为 DeepSeek Harness (DSH) macOS 桌面端提供 120fps 合成层左右侧栏开合动效与 Codex 级三层渐进式工作台体验。

---

## 核心特性

- **全合成层 120fps 左右侧栏开合与三态切换（v0.2.8）**：
  - **Apple Sheet 丝滑曲线 + 半途自适应时长**：采用单调无超调的 `cubic-bezier(0.32, 0.72, 0, 1)`（左栏收起 `280ms` / 展开 `320ms`，右栏工作台打开 `340ms` / 关闭 `300ms`），温和起步消除前几帧硬跳感，半途反向打断时按剩余行程比例 $\sqrt{d}$ 自适应收敛时长，并补齐左栏展开微淡入衔接；
  - **单次排版 + GPU WAAPI FLIP**：接管宿主 `grid-template-columns`、`margin`、`max-width` 与 `padding-right` 的 300ms 逐帧主线程重排，在第 0 帧一次性完成列宽提交并预同步 `--dsh-conversation-column-width`，全程由 GPU `translate3d` / `opacity` 驱动；
  - **物理空间一致与零黑缝**：支持 Inset 圆角卡片同心左圆角滑移、右栏展开时滚动裁剪盒等量外扩（正文零腰斩、零悬空滚动条）、分栏 $\leftrightarrow$ 全屏整板 `translate3d` 滑行 + 顶栏右侧动作簇反向补偿钉住右上角、轮次导轨 `TurnNavigator` 同步跟手、常驻 `对话信息` 面板防重影遮蔽，以及任意时刻半途反向点击的实时坐标连续接力。
- **三层渐进式视界（Codex 体验）**：
  - **态 1（分栏伴生）**：左侧栏 + 中间聊天 + 右侧工具（白板/浏览器/代码/监控）；
  - **态 2（宽幅工作台）**：点击右上角全屏，中间聊天区平滑收起，右侧面板占据中央主视界，**左侧导航栏完好保留、随时可用**；
  - **态 3（极致沉浸）**：按 Mac 原生快捷键 `⌘B` 收起左侧栏，直接达成 100% 满屏无干扰大画布/浏览器。
- **智能安全避让与全局拖拽护盾**：
  - 左侧栏展开时 Tab 栏保留 10px 起始间距；折叠时沿用宿主 `--dsh-frame-leading-clearance`（窗口化 160px / 原生全屏 84px）+ 10px 避让交通灯与左上角控制钮；
  - 分屏拖拽期间自动挂载 `html[data-dsh-dragging]` 屏蔽子 `iframe` 吞噬指针，1:1 实时跟手。

---

## 协议遵循

遵循 `dsh-std/v1` 规范与 `presentation` 领域协议标准。

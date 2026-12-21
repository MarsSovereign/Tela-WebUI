# Tela WebUI

**在自己的显卡上拍长片：像剪故事板一样分叉、重拍、接着往下拍。**
[tela](https://github.com/sfumato-ai/tela) 的网页界面，本地出 AI 视频、配音、生图、超分。不用连线拖节点，填好参数点一下就出片。

[![tela 0.5.26](https://img.shields.io/badge/tela-0.5.26-10B981)](https://github.com/sfumato-ai/tela/releases)
[![最新版本](https://img.shields.io/github/v/release/MarsSovereign/Tela-WebUI?label=版本&color=2563EB)](https://github.com/MarsSovereign/Tela-WebUI/releases)
[![语言](https://img.shields.io/badge/界面-简体%20|%20繁體%20|%20EN-blue)](#多语言)
[![Stars](https://img.shields.io/github/stars/MarsSovereign/Tela-WebUI?style=social)](https://github.com/MarsSovereign/Tela-WebUI)

[English](./README.md) | **简体中文** | [安装](#安装) | [更新日志](./CHANGELOG.zh-CN.md) | [功能清单与授权](./FORK.md)

![故事板树谱：主线和两条分支画成一棵树](./docs/screenshots/storyboard-tree.png)

## 为什么用它

- **能拍长片**：一段接一段往下拍，画面和声音都从上一段停下的地方继续，段数不限。
- **敢试错**：想换个走向就从任意一帧分叉，原来的版本都留着。改了哪段只重跑受影响的段。
- **家用显卡就行**：6GB 显存起步，8GB、12GB、16GB 都有对应的显存档位。
- **参数你说了算**：冲突只提示，不拦截，也不会偷偷改你填的数。
- **跟得上 tela**：tela 出新版本就适配，新功能尽快做进界面。

## 核心特色：多段长视频

*专业模式 → 视频生成 → 多段*

### 故事板树谱

整个工程画成一棵树。一张卡就是一段，同一段的多个版本叠在一起；蓝线是你正在编辑的路线，灰线是其他走法。

- **随处分叉**：从一段的结尾分，或者在逐帧窗口里停到任意一帧，从那里分。剪断处的时间会标在连线上。
- **每条路线各管各的**：段数、提示词、版本、出入点互不影响。分叉前共用的段不用重跑。
- **两头锁住重做**：中间一段不满意，就锁住上一段的结尾和下一段的开头，只重做中间，前后都不动。
- **在树上直接看片**：鼠标停在卡上就播放，点别的路线上的卡就切过去，还能从头串播或导出到任意一张卡。
- **接回来**：分出去的走法可以再接到任意一张卡上；最后一段接回第一段，就是能循环播放的片子。
- **找得到**：搜提示词和段名、收藏喜欢的版本，或者把所有版本平铺出来挑。
- **铺满窗口**：工程大了，用整个屏幕看树，拖动平移，滚轮缩放。

思路来自 [ComfyUI-MiniMaxH3-PrefixStream](https://github.com/knoic/ComfyUI-MiniMaxH3-PrefixStream)，代码是自己写的。

### 接得上

- **画面 + 声音一起承接**：下一段先锁住上一段结尾的画面和最后一截声音再生成，动作、人声、音乐都顺着往下走。
- **往前补、中间补**：新段的结尾可以锁住后一段的开头，用来补铺垫；两头都锁就是过渡段；也可以硬切到新场景。
- **接缝调色**：整条承接链的颜色对齐第一段，避免越往后越亮、越艳。
- **首段锚点**：拿第一段的画面给后面每一段当参考，同一个场景拍很长也不容易走样。
- **压住越接越「烧」**：可以给续写段单独挂 H3 Anti-Burn 这类 LoRA，第一段和硬切的段不受影响。

### 剪得准

- **逐帧编辑器**：点开任意版本，D / F 键一帧一帧看，I / O 设入点出点。结尾崩了剪掉就行，下一段从新的出点接，原片一直保留，随时能改回去。[怎么用](./docs/guide/multiseg-in-out.zh-CN.md)
- **重拍片刻**：只重画框住的几帧，其余画面和声音不动；也可以整段精修，动作和构图不变。
- **串播**：不用导出，把各段连起来播，可以选范围、循环，或者只看某一个接缝。
- **精确预览**：按导出的流程拼好给你看，满意了再存为成片，不用重算。

### 抽卡不乱

- 每段可以反复抽卡，每个版本都记着自己接的是哪个版本，来源变了会提醒。
- 换主线版本时，后面已经接着它出过的段会自动跟着换过去。
- 每段可以单独选类型（文生、首帧、首尾帧、多参考）、时长、提示词、种子和 LoRA，也可以共用一套公共提示词和素材。
- **剧本拆段**：贴一段剧本，大模型拆成一段段的卡片；也可以把现成的视频放进来当一段接着拍。
- **每段 AI 写词**，还能把整个工程连素材打包，换台电脑接着做。

## 其他好用的地方

| | |
|---|---|
| **采样实时预览** | 浮窗显示正在生成的画面，每一步都能回看，发现跑偏随时取消 |
| **更多调度器和 LoRA** | Beta57、KL Optimal、Pika 6 步等调度器；LoRA 数量不限、强度不限，可以是负数，列表能搜索；加速 LoRA 按文件名自动配步数 |
| **潜空间二采** | 先出小图定构图，再放大精修，或者同尺寸直接精修，按 SelfLift 的习惯填 |
| **Ideogram 4.6 生图** | 框内编辑、布局框、旋转和外扩、局部重绘，Magic Prompt 自动扩写 |
| **超分和插帧** | RelayVSR、SeedVR2、RefVSR 2K 超分，RIFE 插到 48 / 60 帧，前后对比能导出 |
| **写提示词** | 台词辅助（按说话人标色）、`@` 引用素材；写词的 LLM 可以直接用 Claude Code，不需要 API Key |
| **省显存** | 4 位文本编码器，或者用 Plato Key 换成 2B / 4B / 8B 小编码器 |
| **素材随手放** | 拖进来、Ctrl+V 粘贴，或者把画廊里的作品直接拖到上传框 |
| **刷新不丢** | 每个输入框都会保存；配方存下专业模式视频页的全部参数，套用时原样恢复 |

## 支持的模型

| 能做什么 | 模型 |
|---|---|
| 视频 + 同步音频：文生、首帧、首尾帧、多参考数字人 | MiniMax-H3（Ref2VA / FL2VA）、FastH3 Omni、pi-H3，以及社区合并底座和 LoRA |
| 视频换人、视频编辑 | Viggle Remake |
| 生图、改图、多参考换装、文字排版 | Ideogram 4.6 dev、MiniMax-H3-Image |
| 视频 / 图片超分 | RelayVSR（×2 / ×4）、SeedVR2、TaoMate-RefVSR（×2） |

## 继承自 Tela Studio 的功能

新手 / 专业双模式、视频换人和对比、故事板分镜、局部重绘、续写、无损配音、4–16MP 超清生图、模型管家一键下载、只读复用 ComfyUI 模型、多显卡选择、Sigma 曲线编辑、画廊、任务队列、完成通知和自动关机，都来自 Shawll（panxxpan）的 [Tela Studio](https://github.com/panxxpan/Tela-H3-Studio) v0.5.1。本项目在它的基础上二次开发并独立维护。

> 本仓库只含界面，`tela` 主程序和模型权重要另外准备，见下面的安装步骤。本项目是非官方作品，与 Sfumato AI 无隶属关系。

## 多语言

顶部点 **简体**、**繁體** 或 **EN** 就能切换，不用重启，下次打开会记住。切换只影响界面文字，不会改你的提示词和参数。想加新语言见[本地化文档](./docs/I18N.md)。

## 需要准备什么

- **系统与显卡**：Windows 10 或 11，NVIDIA 显卡，显存 6GB 起步。`tela` 预编译包面向 `sm_86`、`sm_89`、`sm_120` 架构（RTX 30、40、50 系），多卡主机（如 40 系 + 50 系混插）可直接在界面内指定目标显卡。
- **显卡驱动**：支持 CUDA 12.8 或更高版本（Windows 推荐 `572+` 驱动）。
- **磁盘空间**：预留 40GB 以上空间放模型（4-bit Qwen3-VL 与 Viggle INT4 体积均减半，且支持只读复用 ComfyUI 目录已有模型）。
- **系统内存**：物理内存不超过 32GB 的电脑，建议把 Windows 虚拟内存设为 45GB–65GB（放在固态硬盘上），界面会自动读取本机真实可用提交内存给出防爆提醒。
- **Python**：Python 3.9 以上。没装也没关系，首次启动会自动下载免安装版 Python 3.12。
- **Tela 引擎**：到 [tela Releases](https://github.com/sfumato-ai/tela/releases) 下载 `tela-windows-x86_64-cu134.zip`（CUDA 13+ 驱动）或 `tela-windows-x86_64-cu128.zip` 并解压。最佳兼容 **tela v0.5.26**（通过严格 L0 版本门禁向后兼容 `v0.5.1+`）。

## 安装

1. 在 [本仓库](https://github.com/MarsSovereign/Tela-WebUI) 点 Code → Download ZIP 下载并解压。
2. 把 `studio/` 文件夹、`run_tela.py` 和 `启动Tela创作中台.bat` 放进 `tela` 解压目录，与 `bin` 同级：

   ```text
   D:\Tela\
   ├── bin\tela.exe           官方包自带
   ├── assets\                官方包自带
   ├── presets\               官方包自带
   ├── studio\                本仓库
   ├── run_tela.py            本仓库
   └── 启动Tela创作中台.bat    本仓库
   ```

3. 双击 `启动Tela创作中台.bat`。它会自动查找或下载便携 Python、安装界面依赖并打开窗口。工作期间请保持黑色命令行窗口开启。
4. 点击顶部的「模型管家」：
   - **多卡用户**：先在「运行显卡设备 (`--device`)」选中目标显卡，界面会自动按该卡架构给出精度推荐（如 RTX 50 系自动高亮 `NVFP4`）。
   - **已有 ComfyUI**：填入 ComfyUI 目录并点「关联 / 扫描目录」，零空间复用已有 H3 模型。
   - **全新部署**：选择存放目录，按显卡与玩法勾选组合（50 系首选 NVFP4，30/40 系首选 INT4；依托 50 层按块流式机制，小显存同样可选 21GB 魔搭直连原版 INT8），点击「一键下载所选组合」即可自动补齐 CUDA 12 运行库、FFmpeg 与模型。

## 致谢

- **Shawll（[panxxpan](https://github.com/panxxpan)）** 开发了 [Tela Studio](https://github.com/panxxpan/Tela-H3-Studio)，本项目的界面骨架、任务队列、模型扫描、参数面板都来自他的工作。
- **[Sfumato AI](https://github.com/sfumato-ai)** 开发并开源了 [tela](https://github.com/sfumato-ai/tela) 引擎。

<details>
<summary>Tela Studio 的贡献者（上游，截至 v0.5.1）</summary>

- **[@98jinshanshan](https://github.com/98jinshanshan)** — 贡献模型管家校准/扫描操作拆分与运行按钮上方模式就绪状态条，合入 `v0.4.12`（[PR #31](https://github.com/panxxpan/Tela-H3-Studio/pull/31)、[PR #32](https://github.com/panxxpan/Tela-H3-Studio/pull/32)）。
- **[@wangqianreally](https://github.com/wangqianreally)** — 贡献换人舞台「洋葱皮叠加对比（Onion Skin）」功能及三语本地化，合入 `v0.4.12`（[PR #33](https://github.com/panxxpan/Tela-H3-Studio/pull/33)）。
- **[@jerryYuX](https://github.com/jerryYuX)** — 提出配置附加模型扫描目录（`extra_model_dirs`）需求建议，落地于 `v0.4.12`（[Issue #34](https://github.com/panxxpan/Tela-H3-Studio/issues/34)）。
- **[@chenfanjey](https://github.com/chenfanjey)** — 反馈本地上传与输出重复文件占用空间问题，推动 `v0.4.12` 上线 SHA-256 上传去重与安全清理（[Issue #30](https://github.com/panxxpan/Tela-H3-Studio/issues/30)）。
- **社区微信群友（魔改中台贡献者）** — 分享社区魔改中台特性与交互思路并在 `v0.4.12` 中吸纳落地（实时硬件监控浮窗、日志自动折叠、换人 AI 看片写词、硬切检测、H3 提示词编写参考手册与 Reinhard 色彩迁移）。
- **[@pokedo0](https://github.com/pokedo0)** — 贡献 `21:9` 超宽电影画幅支持，合入 `v0.4.11`（[PR #28](https://github.com/panxxpan/Tela-H3-Studio/pull/28)）。
- **[@jovanyGao](https://github.com/jovanyGao)** — 反馈中文 Windows 提示词 GBK/UTF-8 编码问题，合入 `v0.4.11`（[Issue #27](https://github.com/panxxpan/Tela-H3-Studio/issues/27)）。
- **[@MarsSovereign](https://github.com/MarsSovereign)** — 提供详尽使用体验与优化建议，推动 `v0.4.11` 落地调度器预设、自由实验模式持久化、配方全保真与子模式引导（[Issue #26](https://github.com/panxxpan/Tela-H3-Studio/issues/26)）。
- **[@Ning-987](https://github.com/Ning-987)** — 提出单任务叠加多个 LoRA 需求建议，合入 `v0.4.11`（[Issue #23](https://github.com/panxxpan/Tela-H3-Studio/issues/23)）。
- **[@yishiqwq](https://github.com/yishiqwq)** — 提交详尽的复现环境、根因分析与验收标准，协助完成 `v0.4.5` 多卡 `CUDA_DEVICE_ORDER=PCI_BUS_ID` 对齐、pip 官方 PyPI 回退及竖屏图片/作品库画幅适配（[Issues #18](https://github.com/panxxpan/Tela-H3-Studio/issues/18)、[#19](https://github.com/panxxpan/Tela-H3-Studio/issues/19)、[#20](https://github.com/panxxpan/Tela-H3-Studio/issues/20)），并提出接入官方 MiniMax-H3 写词 Skill 建议（[Issue #25](https://github.com/panxxpan/Tela-H3-Studio/issues/25)）。
- **[@vstone2024](https://github.com/vstone2024)** — 提出多参考图鼠标拖动排序需求建议，修复合入 `v0.4.5`（[Issue #22](https://github.com/panxxpan/Tela-H3-Studio/issues/22)）。
- **[@madisonTc](https://github.com/madisonTc)** — 提供 `hf-mirror.com` 下载异常完整日志，推动加入 HuggingFace 官方直连回退与代理/SSL 排查提示（[Issue #21](https://github.com/panxxpan/Tela-H3-Studio/issues/21)）。
- **[@dj1394](https://github.com/dj1394)** — 提出模型管家高亮并自动展开所需模型列表的需求建议，合入 `v0.4.5`（[Issue #14](https://github.com/panxxpan/Tela-H3-Studio/issues/14)）。
- **[@eokoo](https://github.com/eokoo)** — 反馈本地素材拖放上传触发浏览器跳转（[Issue #12](https://github.com/panxxpan/Tela-H3-Studio/issues/12) 合入 `v0.4.1`）以及关联 ComfyUI 目录在根目录冗余写入硬链接的问题（[Issue #16](https://github.com/panxxpan/Tela-H3-Studio/issues/16) 修复合入 `v0.4.5`）。
- **[@BIGWOO](https://github.com/BIGWOO)** — 贡献繁體中文（`繁體中文`）界面本地化支持（[PR #11](https://github.com/panxxpan/Tela-H3-Studio/pull/11)）。
- **爱鼓捣的大白（微信一群）** — 贡献多项实测稳定性与交互优化并合入 `v0.3.5` 与 `v0.3.7`：`run_tela.py` 解决 ComfyUI 便携包 `._pth` 启动隔离、日志 SSE 重连与贴底滚动、任务总耗时、自动 LoRA 白名单、`runtime_mixed` 隔离、空描述换人防退回提示词、专业模式顶部横向管线条、`@` 素材引用补全、参考图灯箱预览及分栏作品墙思路。
- **[@xiyunyun](https://github.com/xiyunyun)** — 贡献 Windows 上传中文/非 ASCII 文件名纯 ASCII 化修复，彻底避免 `ffprobe` 与 `tela` 路径解析报错（[PR #3](https://github.com/panxxpan/Tela-H3-Studio/pull/3)）。
- **[@aigc-unclejoel](https://github.com/aigc-unclejoel)** — 贡献完整中英文双语界面、本地化自动化测试套件及 `tools/audit_i18n.py` 翻译审计工具（[PR #2](https://github.com/panxxpan/Tela-H3-Studio/pull/2)）。
- **[@jammyjaccy](https://github.com/jammyjaccy)** — 提出并详述多显卡设备选择（`--device`）与 `CUDA_VISIBLE_DEVICES` 需求建议（[Issue #1](https://github.com/panxxpan/Tela-H3-Studio/issues/1)）。
- **[sfumato-ai/tela](https://github.com/sfumato-ai/tela)** — 提供上游原生 C++/CUDA 推理引擎，让本地流畅运行 MiniMax-H3 与 Viggle Remake 成为可能。

</details>

## 许可

- **本分支新增的代码**（清单见 [FORK.md](./FORK.md#授权)）：[Unlicense](./UNLICENSE-FORK.txt)，没有任何限制。
- **来自上游 Tela Studio v0.5.1 的代码**：[Source-Available Community License v1.0](./LICENSE)。个人非商业使用免费；年营收或累计融资达到 100 万美元的组织商用需要找上游作者授权；再分发要保留协议并注明改动。

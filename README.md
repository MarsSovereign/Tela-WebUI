# Tela WebUI

**Shoot long videos on your own GPU: branch, reshoot and keep going, like working on a storyboard.**
A web interface for [tela](https://github.com/sfumato-ai/tela) that makes AI video with sound, images and upscales locally. No node graphs: fill in the settings and press Generate.

[![tela 0.5.26](https://img.shields.io/badge/tela-0.5.26-10B981)](https://github.com/sfumato-ai/tela/releases)
[![Release](https://img.shields.io/github/v/release/MarsSovereign/Tela-WebUI?label=release&color=2563EB)](https://github.com/MarsSovereign/Tela-WebUI/releases)
[![Language](https://img.shields.io/badge/UI-EN%20|%20简体%20|%20繁體-blue)](#languages)
[![Stars](https://img.shields.io/github/stars/MarsSovereign/Tela-WebUI?style=social)](https://github.com/MarsSovereign/Tela-WebUI)

**English** | [简体中文](./README.zh-CN.md) | [Installation](#installation) | [Changelog](./CHANGELOG.md) | [Full feature list and license](./FORK.en.md)

![Storyboard tree: the main version and two branches drawn as one tree](./docs/screenshots/storyboard-tree-en.png)

## Why use it

- **Long videos**: shoot segment after segment. Picture and sound both carry on from where the last one stopped, for as many segments as you like.
- **Safe to experiment**: want another ending? Branch from any frame and keep the original. Only the segments affected by a change are rendered again.
- **Home GPUs are enough**: starts at 6 GB VRAM, with memory settings for 8, 12 and 16 GB cards.
- **Your settings stay yours**: conflicts are shown as hints. Nothing is blocked or quietly changed.
- **Keeps up with tela**: new tela releases are supported quickly, and their features get a place in the interface.

## The main feature: multi-segment long video

*Pro mode → Video → Multi-segment*

### Storyboard tree

The whole project is drawn as one tree. Each card is a segment with its takes stacked on it. The blue line is the route you are editing; grey lines are the other ways the story can go.

- **Branch anywhere**: from the end of a segment, or from any single frame in the frame editor. The cut time is shown on the line.
- **Every route is independent**: its own number of segments, prompts, takes and in / out points. Segments shared before the branch are not rendered again.
- **Remake with both ends locked**: if one segment in the middle is wrong, lock the end of the previous clip and the opening of the next one, and remake only what is between them.
- **Watch it on the tree**: hover a card to play it, click a card on another route to switch, play or export from the start up to any card.
- **Join routes again**: lead a branch back to any card, or the last segment back to the first for a film that loops.
- **Find things**: search prompts and names, mark favourite takes, or lay out every take to choose from.
- **Fill window**: give a big project the whole screen. Drag to pan, scroll to zoom.

The idea comes from [ComfyUI-MiniMaxH3-PrefixStream](https://github.com/knoic/ComfyUI-MiniMaxH3-PrefixStream); the code is our own.

### Seams that hold

- **Picture and sound continue together**: each new segment first locks the last frames and the last bit of sound of the one before, so motion, voices and music carry on.
- **Fill in before or between**: a new segment can end on the opening of the next one, to add a lead-in. Lock both ends and it is a transition. Or cut straight to a new scene.
- **Seam colour matching**: the whole chain is matched to its first segment, so later segments don't drift brighter and more saturated.
- **First-segment anchor**: every later segment gets a frame of the first one as reference, so a long scene keeps its look.
- **Less burn-in over time**: add a LoRA such as H3 Anti-Burn to continued segments only. The first segment and hard cuts are left alone.

### Precise cuts

- **Frame editor**: open any take and step with D / F, set in and out with I / O. If an ending falls apart, cut it off and the next segment continues from the new out point. The full clip is always kept. [How it works](./docs/guide/multiseg-in-out.md)
- **Reshoot a moment**: redraw only the frames you mark, the rest of the picture and all sound stay. Or polish the whole clip with the same motion and framing.
- **Play through**: watch the segments back to back without exporting. Pick a range, loop it, or look at a single seam.
- **Exact preview**: see the join exactly as it will be exported, then save it as the film without computing it again.

### Takes stay organised

- Reroll any segment as often as you like. Every take remembers which take it continues from and tells you when that one changed.
- Switch the main take, and later segments already made from it switch along.
- Each segment has its own type (text, first frame, first/last frame, multi-reference), length, prompt, seed and LoRAs, or shares common prompts and media.
- **Split a script**: paste one and the LLM turns it into segment cards. You can also import a video you already have and continue from it.
- **AI prompt writing per segment**, and project packs that take everything to another computer, media included.

## Also good to have

| | |
|---|---|
| **Live sampling preview** | A floating window shows the picture as it forms. Look back at every step, cancel when it goes wrong |
| **More schedulers and LoRAs** | Beta57, KL Optimal, Pika 6-step and others; any number of LoRAs at any strength, negative too, in a searchable list; speed LoRAs get their step count from the file name |
| **Latent second pass** | Compose small, then upscale and refine, or refine at the same size, filled in the SelfLift way |
| **Ideogram 4.6 images** | Box edit, layout boxes, rotate and outpaint, inpaint, and Magic Prompt |
| **Upscale and interpolation** | RelayVSR, SeedVR2 and RefVSR 2K, RIFE to 48 / 60 fps, before/after comparisons you can export |
| **Prompt writing** | Dialogue helper coloured by speaker, `@` to reference media, and Claude Code as the prompt LLM without an API key |
| **Lower VRAM** | 4-bit text encoder, or a small 2B / 4B / 8B encoder with a Plato Key |
| **Easy media input** | Drag in, paste with Ctrl+V, or drag a result from the gallery into any upload box |
| **Nothing gets lost** | Every input survives a refresh; recipes store and restore every setting of the Pro video page |

## Supported models

| What it does | Models |
|---|---|
| Video with synced audio: text, first frame, first/last frame, multi-reference | MiniMax-H3 (Ref2VA / FL2VA), FastH3 Omni, pi-H3, plus community merges and LoRAs |
| Character swap, video editing | Viggle Remake |
| Image generation, editing, multi-reference, typography | Ideogram 4.6 dev, MiniMax-H3-Image |
| Video / image upscaling | RelayVSR (×2 / ×4), SeedVR2, TaoMate-RefVSR (×2) |

## From Tela Studio

Beginner and Pro modes, character swap with comparison, storyboard shots, inpaint, extend, lossless dub, 4–16 MP images, the model manager with one-click downloads, read-only reuse of ComfyUI models, GPU selection, the sigma curve editor, gallery, queue, notifications and auto shutdown all come from [Tela Studio](https://github.com/panxxpan/Tela-H3-Studio) v0.5.1 by Shawll (panxxpan). This project builds on it and is maintained independently.

> This repository contains the interface only. The `tela` program and model weights are separate, see the installation steps. This is an unofficial project, not affiliated with Sfumato AI.

## Languages

Click **简体**, **繁體** or **EN** in the top bar. It switches at once and is remembered. Only interface text changes, never your prompts or settings. To add a language, see the [localization guide](./docs/I18N.md).

## Requirements

- **OS & GPU**: Windows 10 or 11 with an NVIDIA GPU (6 GB VRAM minimum). Prebuilt `tela` binaries target `sm_86`, `sm_89`, and `sm_120` (RTX 30, 40, and 50 series). Multi-GPU systems (e.g., RTX 40 + RTX 50) are supported via the built-in `--device` selector.
- **Driver**: NVIDIA driver supporting CUDA 12.8+ (`572+` recommended on Windows).
- **Disk Space**: 40 GB+ free space for models (4-bit Qwen3-VL & Viggle INT4 cut footprint roughly in half; existing ComfyUI models can be reused read-only via zero-space discovery in **Settings** / **Models**).
- **System Memory**: On machines with 32 GB RAM or less, set a 45–65 GB Windows page file on SSD. The UI reads the real available commit memory and VRAM for live OOM protection.
- **Python**: Python 3.9+ (portable Python 3.12 is downloaded automatically on first launch if missing).
- **Tela Engine**: Download `tela-windows-x86_64-cu134.zip` (CUDA 13+ drivers) or `tela-windows-x86_64-cu128.zip` from [tela Releases](https://github.com/sfumato-ai/tela/releases) and extract it. Best compatible with **tela v0.5.26** (backward compatible with `v0.5.1+` via automatic L0 version gating).

## Installation

1. On [this repository](https://github.com/MarsSovereign/Tela-WebUI), click **Code → Download ZIP** and extract it.
2. Copy `studio/`, `run_tela.py`, and `启动Tela创作中台.bat` into your extracted `tela` folder alongside `bin`:

   ```text
   D:\Tela\
   ├── bin\tela.exe           from the official tela release
   ├── assets\                from the official tela release
   ├── presets\               from the official tela release
   ├── studio\                from this repository
   ├── run_tela.py            from this repository
   └── 启动Tela创作中台.bat    from this repository
   ```

3. Double-click `启动Tela创作中台.bat`. Keep the background console window open while using the workbench.
4. Click **Models** (模型管家) in the top bar:
   - **Multi-GPU users**: Pick your preferred GPU from **Active GPU Device (`--device`)** first so precision recommendations (e.g., `NVFP4` on RTX 50 series vs. `INT4` on RTX 30/40 series) match that card.
   - **Existing ComfyUI users**: Point to your ComfyUI models folder and click **Link / Scan** to reuse MiniMax-H3 weights with zero extra disk usage.
   - **Fresh setup**: Pick a model directory, select the features you want, and click **Download Bundle** to automatically set up CUDA 12 runtime libraries, FFmpeg, and model weights.

## Acknowledgments

- **Shawll ([panxxpan](https://github.com/panxxpan))** created [Tela Studio](https://github.com/panxxpan/Tela-H3-Studio); its UI skeleton, task queue, model scanning and parameter panels are the base of this project.
- **[Sfumato AI](https://github.com/sfumato-ai)** built and open-sourced the [tela](https://github.com/sfumato-ai/tela) engine.

<details>
<summary>Tela Studio contributors (upstream, up to v0.5.1)</summary>

- **[@98jinshanshan](https://github.com/98jinshanshan)** — Contributed Model Manager calibration/scan separation and per-mode Model Readiness status strips integrated in `v0.4.12` ([PR #31](https://github.com/panxxpan/Tela-H3-Studio/pull/31), [PR #32](https://github.com/panxxpan/Tela-H3-Studio/pull/32)).
- **[@wangqianreally](https://github.com/wangqianreally)** — Contributed the Swap Onion Skin overlay comparison mode and trilingual translations integrated in `v0.4.12` ([PR #33](https://github.com/panxxpan/Tela-H3-Studio/pull/33)).
- **[@jerryYuX](https://github.com/jerryYuX)** — Proposed configurable multi-directory extra model roots (`extra_model_dirs`) landed in `v0.4.12` ([Issue #34](https://github.com/panxxpan/Tela-H3-Studio/issues/34)).
- **[@chenfanjey](https://github.com/chenfanjey)** — Reported duplicate upload/output storage growth, leading to SHA-256 upload deduplication & cleanup landed in `v0.4.12` ([Issue #30](https://github.com/panxxpan/Tela-H3-Studio/issues/30)).
- **WeChat Community Workbench Contributor** — Shared community workbench enhancements & UX ideas adapted in `v0.4.12` (real-time hardware monitor HUD, log auto-collapse, Swap Watch-Prompt, hard-cut detection, H3 prompt reference guide, Reinhard color transfer).
- **[@pokedo0](https://github.com/pokedo0)** — Contributed `21:9` ultrawide aspect ratio support landed in `v0.4.11` ([PR #28](https://github.com/panxxpan/Tela-H3-Studio/pull/28)).
- **[@jovanyGao](https://github.com/jovanyGao)** — Reported Windows GBK/UTF-8 prompt encoding errors resolved in `v0.4.11` ([Issue #27](https://github.com/panxxpan/Tela-H3-Studio/issues/27)).
- **[@MarsSovereign](https://github.com/MarsSovereign)** — Contributed UX feedback driving scheduler presets, persistent expert mode, custom recipe fidelity, and mode hints in `v0.4.11` ([Issue #26](https://github.com/panxxpan/Tela-H3-Studio/issues/26)).
- **[@Ning-987](https://github.com/Ning-987)** — Requested unlimited single-task multi-LoRA stacking landed in `v0.4.11` ([Issue #23](https://github.com/panxxpan/Tela-H3-Studio/issues/23)).
- **[@yishiqwq](https://github.com/yishiqwq)** — Contributed detailed diagnostics, root-cause writeups, and test criteria for multi-GPU `CUDA_DEVICE_ORDER=PCI_BUS_ID` ordering, pip official PyPI fallback on HTTP 403, and vertical aspect auto-detection & gallery layout fixed in `v0.4.5` ([Issues #18](https://github.com/panxxpan/Tela-H3-Studio/issues/18), [#19](https://github.com/panxxpan/Tela-H3-Studio/issues/19), [#20](https://github.com/panxxpan/Tela-H3-Studio/issues/20)), and proposed integrating the official MiniMax-H3 prompt-writing skill in `v0.4.11` ([Issue #25](https://github.com/panxxpan/Tela-H3-Studio/issues/25)).
- **[@vstone2024](https://github.com/vstone2024)** — Proposed drag-and-drop reference image reordering to keep `<Picture N>` indices intact ([Issue #22](https://github.com/panxxpan/Tela-H3-Studio/issues/22)).
- **[@madisonTc](https://github.com/madisonTc)** — Reported `hf-mirror.com` download failures and logs, leading to direct HuggingFace fallback and clearer SSL/proxy guidance ([Issue #21](https://github.com/panxxpan/Tela-H3-Studio/issues/21)).
- **[@dj1394](https://github.com/dj1394)** — Requested highlighting and auto-expanding required bundle models in Model Manager for local weight reuse ([Issue #14](https://github.com/panxxpan/Tela-H3-Studio/issues/14)).
- **[@eokoo](https://github.com/eokoo)** — Reported the global drag-and-drop browser navigation bug fixed in `v0.4.1` ([Issue #12](https://github.com/panxxpan/Tela-H3-Studio/issues/12)) and the ComfyUI `loras/` root hardlink duplication bug fixed in `v0.4.5` ([Issue #16](https://github.com/panxxpan/Tela-H3-Studio/issues/16)).
- **[@BIGWOO](https://github.com/BIGWOO)** — Contributed Traditional Chinese (`繁體中文`) localization support ([PR #11](https://github.com/panxxpan/Tela-H3-Studio/pull/11)).
- **爱鼓捣的大白（微信一群）** — Contributed real-world stability and UX improvements adopted in `v0.3.5` and `v0.3.7`: `run_tela.py` ComfyUI `python_embeded` (`._pth`) fix, SSE log auto-reconnect & smart scrolling, elapsed timer, `is_accel_lora` & `runtime_mixed` guards, empty-description swap prompt hardening, horizontal Pro pipeline rail, `@` reference autocomplete, Lightbox preview, and per-tab gallery filtering.
- **[@xiyunyun](https://github.com/xiyunyun)** — Fixed Windows `ffprobe` / `tela` path issues with non-ASCII / Chinese uploaded filenames ([PR #3](https://github.com/panxxpan/Tela-H3-Studio/pull/3)).
- **[@aigc-unclejoel](https://github.com/aigc-unclejoel)** — Contributed the full Simplified Chinese / English bilingual UI, automated localization tests, and `tools/audit_i18n.py` ([PR #2](https://github.com/panxxpan/Tela-H3-Studio/pull/2)).
- **[@jammyjaccy](https://github.com/jammyjaccy)** — Proposed and detailed the multi-GPU device selection (`--device`) and `CUDA_VISIBLE_DEVICES` workflow ([Issue #1](https://github.com/panxxpan/Tela-H3-Studio/issues/1)).
- **[sfumato-ai/tela](https://github.com/sfumato-ai/tela)** — Built the upstream native C++/CUDA inference engine powering MiniMax-H3 and Viggle Remake.

</details>

## License

- **Code added in this fork** (listed in [FORK.en.md](./FORK.en.md#license)): [Unlicense](./UNLICENSE-FORK.txt). No restrictions at all.
- **Code from upstream Tela Studio v0.5.1**: [Source-Available Community License v1.0](./LICENSE). Free for personal, non-commercial use; organizations at or above USD 1 million in annual revenue or cumulative funding need a commercial license from the upstream author; redistributions must keep the license and document modifications.

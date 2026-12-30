# Changelog

[简体中文](./CHANGELOG.zh-CN.md) | **English**

Changes made in **Tela WebUI** (this fork). Versions are dated; each one is tagged `webui-YYYY.MM.DD` on [Releases](https://github.com/MarsSovereign/Tela-WebUI/releases).
The history of upstream Tela Studio up to v0.5.1, which this fork is built on, is kept in [docs/upstream/CHANGELOG.md](./docs/upstream/CHANGELOG.md).

---

## 2026.12.30

### New
- **Hide all warnings**: a new switch under Settings → MCP & appearance stops showing parameter and VRAM warnings. Rendering is not affected, and a missing model is still reported.

### Changed
- **Works with tela 0.6.3** (recommended): videos with a variable frame rate (phones, screen recordings) are read correctly, large ones need less memory, and the EverWorld-Omni model loads.
- Since tela 0.6.1: RelayVSR no longer drops the last frames when a clip's sound is shorter than its picture, and H3-Image with a reference picture works with the latent second pass. The same seed gives a slightly different picture than on 0.5.26.

### Fixed
- **A failed enlarging pass keeps the finished first pass**, with the reason on the task card, so nothing has to be rendered again.
- 多段 no longer warns about the 22-second limit because of the film's total length; it looks at the longest segment only.
- 多段: reference sizes 512 / 768 / 1024 work again.
- The gallery lists every work instead of the newest 500, and names with # or % open.
- A task history that cannot be written to disk no longer stops the queue.
- When calling off an automatic shutdown fails, the warning stays on screen instead of saying it was cancelled.
- Refilling settings from the history brings back reference sizes and a storyboard's references.

## 2026.12.21

### Highlight: storyboard tree
![Storyboard tree](./docs/screenshots/storyboard-tree-en.png)

A long multi-segment video is now a tree you can branch anywhere. Click "Storyboard tree" on the stage to see the whole project at once: a card per segment, its takes stacked on it, a blue line through the route being edited.
- **Branch from any point**: from a segment's end, or double-click a card and pick a frame in the frame editor. Shared segments are not rendered again.
- **Every route is its own film**: number of segments, prompts, chosen takes and in / out points are separate, so changing one route leaves the others alone. Click a card on another route to switch to it.
- **Remake, both ends locked**: make only the middle segment again, starting on the end of the previous clip and ending on the opening of the next one. The clips around it are not touched.
- **Watch right on the tree**: hover a card to play it, double-click to go frame by frame, play or export from the start up to any card, and "Fill window" for the whole screen.
- **Join an existing segment**: pick a card, press "↪ Join an existing segment…" and click a card on any route. A new segment is put in between that starts on the first one's end and ends on the other one's opening, so two routes meet again.
- **Search, favourites, all takes**: search prompts and names, mark takes with ♡ and highlight only those, or lay out every take of every segment to choose from.
- Existing projects simply open as a tree with one route.

The idea comes from [ComfyUI-MiniMaxH3-PrefixStream](https://github.com/knoic/ComfyUI-MiniMaxH3-PrefixStream); the code is our own.

### New
- **多段: play through without exporting**: "▶ Play through" next to "Export whole film" plays the main version of every segment one after another. Pick a range by dragging the two handles, click the timeline to jump, loop, or click a dot between two segments to see just that seam (2 seconds each side). Segments without a clip are skipped; segments whose settings changed since they were made are marked yellow. It is plain playback, so it also works while a render is running.
- **多段: exact preview**: in the same player, "Make exact preview" joins the chosen range exactly like an export (same seam options) but keeps it in the project instead of your works. "Save as film" then just copies it. The preview goes out of date by itself when a version, in/out point or seam setting changes, and only the latest one is kept per project.
- **多段: frame editor for each version**: click a version's picture to open it large and step through the full original clip one frame at a time. D / F go back / forward 1 frame (hold to keep going, with Shift 10 frames), I / O set the in / out point, Q / W jump to them, Space plays, Enter applies, Esc closes. The points can also be dragged on the timeline, and nothing is cut until you press OK. This replaces the small player and its in/out buttons.
- **多段: first-segment anchor**: gives every continued segment one frame of segment 1 as a reference picture, so a long chain gets much less dark and off-colour, and people keep their face and clothes when the camera leaves them and comes back (6-segment test: colour shift at segment 6 down from 11.6 to 5.2). Off by default; use it when the whole film stays in one scene, not when the scene or the people change.
- **多段: reshoot a moment**: mark a few frames in the frame editor and redraw only those, with their own prompt if you like. The rest of the picture and all of the sound stay as they are, and the result is a new take. The range snaps to steps of 17 frames; as long as the first and last 22 frames are not touched, the following segments don't have to be rendered again.
- **多段: polish a whole clip**: in the same window, "Polish whole clip" goes over the clip once with the model picked now and keeps motion and framing. The redraw strength starts at 0.3; up to 0.5 the following segments stay valid.
- **多段: import a video as a segment**: put a video you already have into the project. It is converted to the project's size and 24 fps, can be trimmed, continued from its end or led up to from before. It is never redrawn itself.
- **多段: close the loop**: one click adds a segment that leads the last one back to the opening of segment 1, so the film can loop forever.
- **多段: split a script**: paste a script or story and the LLM from Settings turns it into segment cards (title, length, prompt, continue or cut). Spoken lines are kept word for word. Add them to the current project or start a new one.
- **多段: switch project**: projects are saved on your computer by themselves; "Project ▾ → Switch project" opens any of them, and a new project no longer loses the current one. Segments can also be given a name, which the tree shows.
- **Plato Keys are back in the UI** (Pro mode: video, character swap, image): use a small Qwen3-VL 2B / 4B / 8B text encoder with its key instead of the 32B one, to save VRAM and disk space. Keys go in the model folder's `plato_keys`, encoders in `text_encoders`; tela's ready-made keys are at [sfumato-ai/tela-showcase](https://huggingface.co/datasets/sfumato-ai/tela-showcase/tree/main/plato-keys/keys). Picking a small encoder picks its key, going back to 32B clears it, and a pair that doesn't fit is flagged before you run.

### Changed
- **Video sizes match ComfyUI**: every quality step and aspect now uses the same formula as ComfyUI's Resolution Selector (1 MP = 1024x1024, multiples of 32), so recipes carry over as they are. For example 16:9 at 0.7 MP goes from 1120x640 to 1152x640, 0.98 MP from 1312x736 to 1344x768, 2.0 MP from 1888x1056 to 1920x1088. A step has slightly more pixels than before (about 3-7% at 16:9), so it needs a little more VRAM and time. 多段 projects that already have clips keep their old size, so seams are not stretched.
- **多段: seam interpolation is off by default**, also in existing projects. Continued seams already move on smoothly; redrawing 4 frames with RIFE blurred them and could look like a brief hitch. The switch is still there for a seam where the motion clearly jumps.
- **多段: switching takes brings the following segments along**: when a later segment already has a take made from the one you switch to, that take is picked too instead of being rendered again. If a card has changes that were not run yet, it asks first.

### Fixed
- Saved recipes now include the latent second pass (upscaler, mode, small-image ratio, hires steps, refine strength and steps, second sampler). It was not stored before, so loading a recipe kept whatever was set. Save older recipes once more to add it.
- **多段 out point kept one frame too few**: "Out = here" cut off the frame you were looking at. That frame is now the last one of the film.
- **多段 export always uses the main versions**: when a card's settings matched another version, the export could silently switch the main line to that one.
- The app showed version 2026.12.18 after updating to 2026.12.20, so it kept offering the same update.

## 2026.12.20

### New
- **More schedulers**: Normal, Beta57, Beta (ComfyUI 0.6/0.6), Exponential, KL Optimal and Linear Quadratic join the scheduler list. They use the same formulas as the ComfyUI schedulers of the same name on H3's shifted sigmas (checked against ComfyUI's own output), so a ComfyUI recipe's scheduler can be picked here directly.
- **Long prompts no longer fail at the very end on Windows**: tela embeds every option plus the prompt in the MP4 through one ffmpeg command, and Windows caps a command line at 32,767 characters, so a very long prompt or storyboard could fail at the final mux after the whole render (WinError 206). When the estimate gets close, Studio now asks tela to write that render info to a `.json` file next to the video instead (with a notice in the log). Idea from upstream Studio v0.5.5.
- **Opening the launcher again reconnects**: if Tela WebUI from the same folder is already running (say the browser window was closed by mistake), the launcher just opens it again, queue included, instead of starting an empty second copy on the next port. `--new-instance` or `TELA_PORT` still starts another one. Idea from upstream Studio v0.5.6.
- **Latent second pass: same-size refine, refine steps, second-pass sampler** (tela 0.5.26+): the upscaler list has a new "No upscale · same-size refine" choice that skips the upscale and refines with noise right at the canvas size (`none:denoise=<d>`); the refine step count can now be set by hand (empty = tela derives it from first-pass steps × denoise); and a "Second-pass sampler" picker sets the stage-2 sampler for split and refine (default: same as the first pass). All three are recorded with the render and come back with Reuse. From sfumato-ai/tela#427.
- **多段: continued segments keep the latent second pass** (tela 0.5.26+): tela now accepts the locked overlap audio together with `--latent-upscaler` (sfumato-ai/tela#460), so a continued segment no longer drops to a direct render at the final size (except in upscale-only mode, which tela does not allow with a locked canvas); on older tela it still does.
- **Hide preview / hide recent works**: buttons next to the result stage title and the recent-works title hide the result (and its parameters and prompt) or the thumbnails, for when others are around; the choice is remembered on the next start, and hiding the preview pauses playback. Idea from upstream Studio v0.5.5.

### Changed
- **LoRA strength has no range limit**: every LoRA strength field (main, second, extra rows, beginner rows, 多段 continuation LoRA) takes any number, negatives included, and it goes to tela as typed (it used to be cut to 0–2).
- **Generation params panel tidied**: the prompt (with the negative prompt, if any) moved to the bottom and starts folded, with a one-line peek and Copy; sampling now lists every field of the Sampling page, grouped one line each: sampler / steps / CFG / shift; the scheduler by name (numbers only for hand-typed sigmas); TeaCache / Spectral / DnA ref cache; Spark mode / Tau / Warmup / Min Rows / block-order reuse; guidance / SLG / refiner residency / metadata — off and auto shown as such — plus DWD and extra CLI args when set. Long items take a full row, short ones sit in pairs. Renders now record the scheduler name, and Reuse brings it back.
- **tela 0.5.26**: best compatible version (Mie-Tela runtime updated too). Lossless speedups, a fix for ringing with Spectral + LCM, plus 0.5.25's fix for a buzz in the audio when Spark and Spectral are on together.
- **Saved recipes dropdown**: hover a saved recipe to rename or delete it right in the list (no need to select it first); the current recipe is highlighted.

### Fixed
- **多段 continuation LoRA at strength 0** no longer turns into 0.5.
- The check that warns about a latent second pass with a locked audio window now also sees windows written with units (`:0s-1500ms`), as 多段 writes them; it only applies to tela older than 0.5.26.
- **多段: deleting a version no longer undoes prompt edits**: deleting a take only removes its video and cache; the card keeps the prompt and settings as they are now, instead of jumping back to the remaining version's.
- **Generation params panel** (under each result): lists every LoRA used (main, second and extra rows, one per line) and leaves out switched-off ones; a new "Latent second pass" entry shows the upscaler, mode, small-image ratio / second-pass steps or denoise (a continued 多段 segment that skipped that stage on older tela shows none).
- Recipes saved since the LoRA on/off switches came in could not be picked or deleted: applying one restored its LoRA switches as if you had clicked them, which cancelled the recipe at once.

## 2026.12.18

### Changed
- **tela 0.5.24**: best compatible version (Mie-Tela runtime updated too). Its fix for the latent upscaler keeping the 多段 continuation lock (tela#349) was verified (45.96 dB on the locked frames), but tela still refuses the overlap audio lock together with the latent upscaler, so continued segments keep rendering directly at the final size for now; requested upstream ([sfumato-ai/tela#460](https://github.com/sfumato-ai/tela/issues/460)).

### New
- **LiteCa step cache** (tela 0.5.24): pick `liteca` in the step-cache list; about 1.7× faster on deterministic samplers (euler and the like) with 10+ steps; tela skips it by itself on lcm and other stochastic samplers.
- **Spectral `speed`** (tela 0.5.24): a third Spectral setting that also shrinks reference pictures and videos on the coarse steps, about 7–10% faster than `on` when there are references.
- **NVENC video output** (tela 0.5.24): Settings → output video encoding: libx264 (default), auto (graphics card when it has NVENC) or h264_nvenc; finishes the clip faster with near-identical quality.
- **Ideogram inpaint / img2img** (tela 0.5.24): with an Ideogram checkpoint, the image page's Inpaint mode now repaints only the masked area natively (outside pixels unchanged, picture keeps its size); without a mask it is img2img at the chosen denoise. Older tela still falls back to reference editing.
- **Export compare**: the upscale and character-swap stages have an "Export compare" button that saves source and result side by side as one MP4 (PNG for pictures); Shift+click stacks them top / bottom. The source is scaled to the result's size, and the result's sound is used (else the source's). Idea from [tela-workspace](https://github.com/mangfufu/tela-workspace).
- **NVENC preset**: Settings → graphics card encoding preset p1 (fastest) … p7 (best), p4 by default; used only with h264_nvenc.
- **RefVSR 2K upscale** (tela 0.5.24): a new "RefVSR 2K" engine on the upscale page runs TaoMate-RefVSR, an H3 render that takes a video to 2× (about 2K) guided by a prompt and an optional reference picture. You pick any H3 base yourself (community bases often don't say ref2va in the name, or are hybrids). The adapter LoRA and upsampler are in the Model Manager.

### Fixed
- **Character swap "AI watch" on landscape videos**: the 4-column contact sheet used an odd cell height (189 px) that could make ffmpeg fail; cells are now 352×198. The filter graph is also passed in a file, so videos with many shots no longer hit Windows' 8191-character command-line limit (works with old ffmpeg and with ffmpeg 7.1+/9).
- The Spectral hint now says it cannot be used with latent upscale, inpainting, windowing or continued 多段 segments.

## 2026.12.17

### Changed
- **Our own name and version in the app**: the page title, top-left label, launcher window, notifications and update dialog say Tela WebUI, and the version shown is this release's date (2026.12.17) instead of upstream's v0.5.1.
- **Check for updates looks at this repo**: it reports the latest Tela WebUI release and links to its page; to update, run `git pull` (git installs) or download the new release over the old one. It no longer points at upstream Studio's releases.

### New
- **多段 in / out points**: under each version's player, set the in or out point at the playhead, or press "End back 17 frames" when the ending goes wrong. The film uses only that part, and the next segment continues from the new out point on the next run (only it re-renders). The original clip is never touched: Clear brings the whole version back and the next segment returns to its earlier version from cache. Ends locked to a neighbour's frames cannot be cut.
- **多段 export a range**: Project ▾ → Export a range… joins only, say, segments 2–4. Guide: [docs/guide/multiseg-in-out.md](./docs/guide/multiseg-in-out.md).
- **Ideogram edit in a box** (image page, Pro mode): draw a box on your picture; only that part (with some room around it) goes to Ideogram 4.6, then it is pasted back with a soft edge and matched tone. Nothing outside the box changes, and the result keeps your picture's full size.
- **Ideogram layout boxes** (new pictures): draw boxes on an empty frame and say what goes in each, or which words to write; they become placement sentences after your prompt.
- **Ideogram rotate / outpaint** (image page, Pro mode): drag handles right on the picture to crop, turn it and add space on any side; Ideogram 4.6 paints the new area with AusBoss's Outpaint LoRA (in the Model Manager), then the original is put back over the kept part with a soft edge and the new area is tone-matched.
- **tela 0.5.23**: recommended version; Mie-Tela runtime updated too. Fixes the Windows VRAM floor (≈13.8 GB cap on 16 GB cards) and LoRAs with full-width AdaLN keys on curve-form checkpoints.
- **RIFE frame interpolation** on the upscale page (24 → 48 / 60 fps), results in the gallery with the before/after view.
- **LoRA on/off switches** for main, secondary and every extra LoRA; switched-off LoRAs stay in the params.
- **Reuse params, two ways**: settings only (media, prompt and multi-segment project untouched) or everything.
- **`--spectral`** speed-up option (tela 0.5.23).
- **Character swap background reference**: a "background" extra image becomes an environment-only reference in the AI prompt.
- 多段: the custom output name is used for segment clips.
- 多段: an extra LoRA for continued segments only (shared settings), e.g. H3 Anti-Burn at 0.5.
- 多段 works with the pi-H3 DWD adapter (verified: continuation, seam colour matching, seam interpolation, full export). The DWD/windowing hint no longer suggests DWD is single-shot only.

### Fixed
- Seam interpolation converts with the clip's colour matrix (BT.709 since tela 0.5.23), so redrawn frames no longer shift colour.
- 多段 re-encodes (continuation canvas, trims, seam colour matching, joins, seam interpolation, frame interpolation) keep the source's colour tags; before, the full film and the canvas handed to tela came out untagged.
- Pro card titles no longer squeeze into a vertical strip; the 多段 canvas header shows only the size.
- The tela version hint no longer says "recommended 0.5.8".

## 2026.12.16.2

> **Note for existing recipes:** with the latent upscaler on, the canvas now means the *final output* size (it used to be the stage-1 size). A recipe saved before this release renders at half the size you expect; set the canvas to the output size you want.

### Changed
- **Latent two-stage upscale works like ComfyUI SelfLift**: the canvas is the final output size; set the small-image ratio (stage 1 renders at canvas × ratio) and, for split, the hires steps (S1 = total − hires). The separate S1, split-sigma, scale and output W×H fields are gone. Multi-segment continued segments, which skip the latent stage (tela#349), now render directly at the canvas size.
- Mode labels: split (SelfLift-like) / upscale+refine (upscale, then refine with the same model) / upscale_only (upscale only, no resampling), each with a one-line explanation. 3D-Conv / LMS are labelled "latent upscale models" (they only upscale). The refine-steps hint now says plainly that tela derives the steps from stage-1 steps × denoise.
- A different model for the refine pass, same-size refine and a separate refine step count are requested upstream ([sfumato-ai/tela#427](https://github.com/sfumato-ai/tela/issues/427)) and will follow once tela supports them natively.

### Docs
- README (English and Chinese) now describes Tela WebUI's own features in full; upstream features are summarised with credit. This changelog lists only Tela WebUI's changes; the upstream history moved to `docs/upstream/`.

## 2026.12.16

### New
- **Live sampling preview window**: live frames from tela's HUD preview, a thumbnail per step, VRAM and seconds per step, draggable and resizable, follows the task's aspect ratio, with a "Cancel current task" button. The log panel stays collapsed while a task runs and opens by itself on errors.
- **Upscale before/after view**: Result / Side by side / Drag curtain on the upscale stage, source and upscaled videos playing in sync.
- **Dialogue helper**: "+ Dialogue" inserts `(S1) says: <d>[Chinese] …</d>` and alternates speakers; each speaker's lines are colour-marked inside the prompt box (video prompts, expanded editor, every multi-segment prompt).
- **Ctrl+V paste**: paste an image or file into the upload box under the mouse, including multi-segment frame slots, segment media and shared media.
- **Drag from the gallery**: drop a finished result straight into an upload box; the real file is used, never its thumbnail.
- **N-step distilled LoRAs** (turbo, DMAD, TaoMate, FastH3 VSA …) are recognised by file name and get their step count, euler and CFG 1.

### Fixed
- `lightx2v_turbo_4step` was run with 8 steps; it now uses 4.
- Upscaling a gallery video sometimes sent the 360 px thumbnail and produced a single image.
- Upscale-only jobs opened the sampling preview.
- Without a TAEH3 decoder tela tried to download it from HuggingFace (stalls without a proxy); the preview now falls back to linear.
- `@` media references: the full-width `＠` works, the list opens after the input method commits, it no longer closes when moving to the expanded editor, and it sits above that editor.
- Deleting a multi-segment take now removes it from the gallery immediately.
- Multi-segment page fully translated to English and Traditional Chinese.

### Project
- Renamed to **Tela WebUI** (github.com/MarsSovereign/Tela-WebUI); new README in English and Chinese, English FORK.en.md, clean screenshots, first release.

## 2026.12.15

### New
- **Independent fork** of Tela Studio v0.5.1; upstream Studio updates are no longer pulled or checked.
- **tela 0.5.22 support**: fp16 video VAE decode (lossless), `text=w4a16` (INT8 text encoder compressed to 4 bits at load time); both fall back on older tela.
- **Multi-segment: prepend (↑)**: a new segment whose ending is locked to the start of the next segment, for adding shots in front.
- **Multi-segment: bridge segments**: each seam has a direction (continue ↓ / prepend ↑ / hard cut); a segment both seams point to bridges its neighbours. "Insert bridge" on any seam; AI prompt writing for a bridge only describes the motion between the two states.
- **Multi-segment: take management**: takes keep their number for life; delete a take (and optionally everything continuing from it); every take shows which takes it continues from and warns when that source changed or was deleted.
- **Pika 6-step scheduler** preset: lcm, CFG 1, official sigmas.

### Fixed
- Ideogram lists only the Qwen3-VL 8B text encoder and passes it to tela explicitly, so H3's 32B encoder is never used by mistake.
- Upstream v0.5.1's LoRA dropdown styling no longer overrides this fork's LoRA rows and strength boxes.

## 2026.12.14 and earlier

### New
- **Multi-segment long videos**: any number of segments with picture + audio continuation, takes and main line with re-rendering of only the affected segments, seam colour matching, RIFE seam interpolation, per-segment AI prompt writing, shared prompt and media, one-click full export, project packages, live progress.
- **Ideogram 4.6**: own model scan and command, its own group in the image model list, 2 MP default, `--snapback` for edits, **Magic Prompt** with the configured LLM.
- **Claude Code as the prompt LLM** (no API key).
- **Settings as typed**: all checks are advisory only; recipes store every Pro video field; every input on every page survives a reload.
- **LoRAs**: searchable lists with full file names, unlimited extra LoRAs in Beginner mode too.
- **Model folders**: own models folder plus flat extra folders, ComfyUI outside the default location; "full" VRAM policy.

### Fixed
- LoRA strength boxes no longer swallow the decimal point, and a box being typed in is never overwritten.
- Multi-segment lengths follow tela's 17k+5 frame rule; audio-lock windows computed per seam.

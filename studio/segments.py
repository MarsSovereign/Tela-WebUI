"""Local: Director-style mixed multi-segment video with tail continuation.

One queue task runs every segment in order. Each segment is an ordinary Studio
video render (``_worker_gen_video``) with per-segment overrides; a continued
segment gets the previous segment's tail as ``--canvas`` + ``--mask`` (frames
locked) and the tail audio locked through ``--audio forced:0s-<ms>`` (tela #233),
then the locked prefix is trimmed and all bodies are concatenated.

Verified on tela 0.5.20 (2026-12-13): locked frames ~45 dB, overlap audio corr 1.00.
Continuation + ``--latent-upscaler``: tela 0.5.24 keeps the video lock through stage 2 (sfumato-ai/tela#349, PR #446;
verified 45.96 dB on the locked frames). Before tela 0.5.26 the overlap audio lock (``--audio <canvas>:0s-<ms>``) was
refused together with the latent upscaler, so continued segments skipped the latent stage and rendered directly at
the final size; tela 0.5.26 accepts that audio window (sfumato-ai/tela#460), so they keep the latent stage there.
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import re
import shutil
import time
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Any, Callable

from studio.compilers.media_grid import legacy_video_size, probe_media_file

FPS = 24
CTX_CHOICES = (5, 22, 39, 56)
SEQ_SUBDIR = "seq_projects"  # under outputs/, outside videos/ so the gallery only shows final joins
MAX_TAKES = 20  # kept versions per segment (the oldest ones no storyboard route shows are deleted beyond this)
SEQ_TMP = "_seqtmp"  # transient render location under videos/ (moved out right after each segment)


# ----------------------------------------------------------------------------- helpers

def snap_ctx(n: Any) -> int:
    try:
        v = int(n)
    except (TypeError, ValueError):
        v = 22
    if v <= 5:
        return 5
    k = max(0, round((v - 5) / 17))
    return 17 * k + 5


def safe_id(raw: Any) -> str:
    s = "".join(ch for ch in str(raw or "") if ch.isalnum() or ch in "-_")
    return s[:48] or "default"


def _run(cmd: list[str]) -> None:
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        tail = (p.stderr or p.stdout or "").strip().splitlines()[-3:]
        raise RuntimeError("ffmpeg 失败：" + " | ".join(tail))


def probe(ffprobe: str, path: Path) -> dict[str, Any]:
    p = subprocess.run(
        [ffprobe, "-v", "error", "-count_frames", "-show_entries",
         "stream=codec_type,width,height,nb_read_frames:format=duration", "-of", "json", str(path)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    info: dict[str, Any] = {"frames": 0, "width": 0, "height": 0, "has_audio": False, "duration": 0.0}
    try:
        d = json.loads(p.stdout or "{}")
    except json.JSONDecodeError:
        return info
    for st in d.get("streams", []):
        if st.get("codec_type") == "video" and not info["frames"]:
            info["frames"] = int(st.get("nb_read_frames") or 0)
            info["width"] = int(st.get("width") or 0)
            info["height"] = int(st.get("height") or 0)
        elif st.get("codec_type") == "audio":
            info["has_audio"] = True
    try:
        info["duration"] = float((d.get("format") or {}).get("duration") or 0.0)
    except (TypeError, ValueError):
        pass
    return info


def fingerprint(obj: Any) -> str:
    return hashlib.sha1(json.dumps(obj, sort_keys=True, ensure_ascii=True, default=str).encode()).hexdigest()


def _file_stamp(p: str) -> str:
    if not str(p or "").strip():
        return ""  # Path("") is the current directory — its mtime changes all the time
    try:
        st = Path(p).stat()
        return f"{st.st_size}:{int(st.st_mtime)}"
    except OSError:
        return "missing"


# ----------------------------------------------------------------------------- media prep

_TAG_FLAGS = (("color_space", "-colorspace"), ("color_primaries", "-color_primaries"),
              ("color_transfer", "-color_trc"), ("color_range", "-color_range"))


def _color_tags(ffmpeg: str, src: Any) -> list[str]:
    """ffmpeg flags that keep src's colour tags on a re-encode (tela 0.5.23 tags its clips BT.709). Without them the
    output is untagged and players / tela's own canvas reader may assume BT.601, shifting colours at every seam."""
    if not src or not Path(str(src)).is_file():
        return []
    exe = Path(ffmpeg)
    ffprobe = str(exe.with_name("ffprobe" + exe.suffix)) if exe.name.lower().startswith("ffmpeg") else "ffprobe"
    try:
        p = subprocess.run([ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries",
                            "stream=" + ",".join(k for k, _ in _TAG_FLAGS), "-of", "json", str(src)],
                           capture_output=True, text=True, timeout=30)
        s = (json.loads(p.stdout or "{}").get("streams") or [{}])[0]
    except (OSError, ValueError, subprocess.SubprocessError):
        return []
    out: list[str] = []
    for key, flag in _TAG_FLAGS:
        v = str(s.get(key) or "")
        if v and v != "unknown":
            out += [flag, v]
    # with a rawvideo input ffmpeg drops primaries/transfer unless x264 writes them itself
    x264 = [f"{n}={s[k]}" for k, n in (("color_primaries", "colorprim"), ("color_transfer", "transfer"), ("color_space", "colormatrix"))
            if str(s.get(k) or "") not in ("", "unknown")]
    return out + (["-x264-params", ":".join(x264)] if x264 else [])


def trim_media(ffmpeg: str, src: str, start: float | None, end: float | None, kind: str, cache_dir: Path) -> str:
    """Cut [start, end) of a video/audio ref into the project cache. Returns the original path when untrimmed."""
    s = float(start or 0.0)
    e = float(end) if end not in (None, "") else None
    if s <= 0.0 and e is None:
        return src
    key = fingerprint([src, _file_stamp(src), round(s, 3), None if e is None else round(e, 3), kind])[:16]
    ext = ".wav" if kind == "audio" else ".mp4"
    out = cache_dir / f"trim_{key}{ext}"
    if out.is_file():
        return str(out)
    cache_dir.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg, "-v", "error", "-y", "-ss", f"{s:.3f}"]
    if e is not None:
        cmd += ["-t", f"{max(0.05, e - s):.3f}"]
    cmd += ["-i", src]
    if kind == "audio":
        cmd += ["-vn", "-ac", "2", "-ar", "32000", str(out)]
    else:
        cmd += ["-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, src), "-c:a", "aac", "-b:a", "256k", str(out)]
    _run(cmd)
    return str(out)


def build_canvas_span(
    ffmpeg: str, ffprobe: str, head: tuple[Path, int] | None, tail: tuple[Path, int] | None, total: int, out: Path,
    *, redraw_head: float = 0.0, redraw_tail: float = 0.0, audio: str = "generate", drive: str = "",
    drive_start: float = 0.0,
) -> tuple[Path, Path]:
    """Canvas for a segment locked at one or both ends.

    ``head`` = (previous segment, ctx): its last ``ctx`` frames open the canvas (forward continuation).
    ``tail`` = (next segment, ctx): its first ``ctx`` frames close the canvas (+Before). Both = a Bridge.
    The new part in between is a clone of the nearest locked frame (it is fully regenerated). Mask: black (keep)
    over the locked parts (gray with ``redraw_*`` > 0 = partial re-denoise), white over the new part. Canvas audio:
    the locked parts' own sound, with the drive audio (``audio == 'lock'``) or silence in between.
    """
    if not head and not tail:
        raise ValueError("canvas needs a head or a tail")
    ch = int(head[1]) if head else 0
    ct = int(tail[1]) if tail else 0
    new = total - ch - ct
    if new < 1:
        raise RuntimeError(f"这一段太短：总共 {total} 帧，两头锁住 {ch + ct} 帧，没有新内容了")
    hi = probe(ffprobe, head[0]) if head else None
    ti = probe(ffprobe, tail[0]) if tail else None
    if hi and int(hi["frames"]) < ch:
        raise RuntimeError(f"上一段只有 {hi['frames']} 帧，不够承接 {ch} 帧")
    if ti and int(ti["frames"]) < ct:
        raise RuntimeError(f"下一段只有 {ti['frames']} 帧，不够倒接 {ct} 帧")
    ref = hi or ti
    w, h = int(ref["width"]), int(ref["height"])
    dur = total / FPS
    inputs: list[str] = []

    def inp(path: Any, *pre: str) -> int:
        inputs.extend([*pre, "-i", str(path)])
        return sum(1 for x in inputs if x == "-i") - 1

    vparts, aparts, filt = [], [], []
    want_audio = audio != "mute" and bool((hi and hi["has_audio"]) or (ti and ti["has_audio"]) or (audio == "lock" and drive))

    def silence(label: str, secs: float) -> None:
        filt.append(f"anullsrc=r=32000:cl=stereo,atrim=end={secs:.6f}[{label}]")

    if head:
        pf = int(hi["frames"])
        k = inp(head[0])
        filt.append(f"[{k}:v]trim=start_frame={pf - ch},setpts=PTS-STARTPTS[vh]")
        vparts.append("[vh]")
        if want_audio:
            if hi["has_audio"]:
                filt.append(f"[{k}:a]atrim=start={(pf - ch) / FPS:.6f},asetpts=PTS-STARTPTS,aresample=32000,"
                            f"aformat=channel_layouts=stereo,apad=whole_dur={ch / FPS:.6f},atrim=end={ch / FPS:.6f}[ah]")
            else:
                silence("ah", ch / FPS)
            aparts.append("[ah]")
    # the new part: clone of the last head frame (or the first tail frame)
    if head:
        k = inp(head[0])
        filt.append(f"[{k}:v]trim=start_frame={int(hi['frames']) - 1},setpts=PTS-STARTPTS,"
                    f"loop=loop={new - 1}:size=1:start=0,setpts=N/{FPS}/TB[vm]")
    else:
        k = inp(tail[0])
        filt.append(f"[{k}:v]trim=end_frame=1,setpts=PTS-STARTPTS,loop=loop={new - 1}:size=1:start=0,setpts=N/{FPS}/TB[vm]")
    vparts.append("[vm]")
    if want_audio:
        if audio == "lock" and drive:
            k = inp(drive, "-ss", f"{max(0.0, float(drive_start)):.3f}")
            filt.append(f"[{k}:a]aresample=32000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS,"
                        f"apad=whole_dur={new / FPS:.6f},atrim=end={new / FPS:.6f}[am]")
        else:
            silence("am", new / FPS)
        aparts.append("[am]")
    if tail:
        k = inp(tail[0])
        filt.append(f"[{k}:v]trim=end_frame={ct},setpts=PTS-STARTPTS[vt]")
        vparts.append("[vt]")
        if want_audio:
            if ti["has_audio"]:
                filt.append(f"[{k}:a]atrim=end={ct / FPS:.6f},asetpts=PTS-STARTPTS,aresample=32000,"
                            f"aformat=channel_layouts=stereo,apad=whole_dur={ct / FPS:.6f},atrim=end={ct / FPS:.6f}[at]")
            else:
                silence("at", ct / FPS)
            aparts.append("[at]")
    filt.append(f"{''.join(vparts)}concat=n={len(vparts)}:v=1,setpts=N/{FPS}/TB[v]")
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg, "-v", "error", "-y", *inputs]
    if want_audio:
        filt.append(f"{''.join(aparts)}concat=n={len(aparts)}:v=0:a=1,apad=whole_dur={dur:.6f},atrim=end={dur:.6f}[a]")
        cmd += ["-filter_complex", ";".join(filt), "-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "320k"]
    else:
        cmd += ["-filter_complex", ";".join(filt), "-map", "[v]"]
    cmd += ["-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, (head or tail or (None,))[0]),
            "-frames:v", str(total), str(out)]
    _run(cmd)

    def gray(r: float) -> str:
        g = max(0, min(242, int(round(float(r or 0.0) * 255))))
        return f"0x{g:02x}{g:02x}{g:02x}"
    spans = [(gray(redraw_head), ch), ("white", new), (gray(redraw_tail), ct)]
    spans = [x for x in spans if x[1] > 0]
    mask = out.with_name(out.stem + "_mask.mp4")
    mcmd = [ffmpeg, "-v", "error", "-y"]
    for color, n in spans:
        mcmd += ["-f", "lavfi", "-i", f"color={color}:s={w}x{h}:r={FPS}:d={n / FPS + 1:.3f}"]
    mf = ";".join(f"[{i}]trim=end_frame={n}[m{i}]" for i, (_c, n) in enumerate(spans))
    mf += ";" + "".join(f"[m{i}]" for i in range(len(spans))) + f"concat=n={len(spans)}:v=1,setpts=N/{FPS}/TB"
    _run(mcmd + ["-filter_complex", mf, "-frames:v", str(total), "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", str(mask)])
    return out, mask


def build_canvas(
    ffmpeg: str, ffprobe: str, prev: Path, ctx: int, total: int, out: Path,
    *, redraw: float = 0.0, audio: str = "generate", drive: str = "", drive_start: float = 0.0,
) -> tuple[Path, Path]:
    """Forward continuation: ``prev``'s last ``ctx`` frames open the canvas."""
    return build_canvas_span(ffmpeg, ffprobe, (prev, ctx), None, total, out, redraw_head=redraw,
                             audio=audio, drive=drive, drive_start=drive_start)


def build_canvas_before(
    ffmpeg: str, ffprobe: str, nxt: Path, ctx: int, total: int, out: Path,
    *, redraw: float = 0.0, audio: str = "generate", drive: str = "", drive_start: float = 0.0,
) -> tuple[Path, Path]:
    """+Before: ``nxt``'s first ``ctx`` frames close the canvas."""
    return build_canvas_span(ffmpeg, ffprobe, None, (nxt, ctx), total, out, redraw_tail=redraw,
                             audio=audio, drive=drive, drive_start=drive_start)


def trim_clip(ffmpeg: str, src: Path, out: Path, skip_frames: int, keep_seconds: float | None,
              end_frame: int | None = None) -> Path:
    """Drop the first ``skip_frames`` (video + audio); optionally cap the length, or end before ``end_frame``."""
    cmd = [ffmpeg, "-v", "error", "-y", "-i", str(src)]
    t0 = skip_frames / FPS
    vf = f"trim=start_frame={skip_frames},setpts=PTS-STARTPTS"
    af = f"atrim=start={t0:.6f},asetpts=PTS-STARTPTS"
    if end_frame is not None:
        vf = f"trim=start_frame={skip_frames}:end_frame={end_frame},setpts=PTS-STARTPTS"
        af = f"atrim=start={t0:.6f}:end={end_frame / FPS:.6f},asetpts=PTS-STARTPTS"
    elif keep_seconds:
        vf += f",trim=end={keep_seconds:.6f}"
        af += f",atrim=end={keep_seconds:.6f}"
    info_has_audio = True
    try:
        p = subprocess.run([ffmpeg.replace("ffmpeg", "ffprobe"), "-v", "error", "-select_streams", "a", "-show_entries",
                            "stream=index", "-of", "csv=p=0", str(src)], capture_output=True, text=True)
        info_has_audio = bool((p.stdout or "").strip())
    except OSError:
        pass
    if info_has_audio:
        cmd += ["-filter_complex", f"[0:v]{vf}[v];[0:a]{af}[a]", "-map", "[v]", "-map", "[a]", "-c:a", "aac", "-b:a", "256k"]
    else:
        cmd += ["-vf", vf]
    cmd += ["-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, src), str(out)]
    _run(cmd)
    return out


# ----------------------------------------------------------------------------- seam colour levelling + bridge
# Ported from a ComfyUI music-video workflow where the same seams were tuned. H3 segments drift brighter/more saturated one after another, so every chain of
# continued segments is levelled to its FIRST segment (smoothed per-frame stats, ~2 s window), and what is left
# at each seam is split over +-24 frames on both sides. Differences from the MV code, both measured 2026-12-13:
#   * done on raw Y/U/V planes: an RGB round trip through ffmpeg's 4:2:0 conversion shifts every channel by
#     ~1.3 levels, as big as the seam itself;
#   * fixed dither instead of +0.5 rounding, or a fading offset drops in visible whole-level stairs.
# Hard cuts (a segment that does not continue) start a new chain and are never levelled or bridged.

def _yuv_stream(ffmpeg: str, path: Path):
    return subprocess.Popen([ffmpeg, "-v", "error", "-i", str(path), "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
                            stdout=subprocess.PIPE)


def _yuv_encoder(ffmpeg: str, src: Path, out: Path, w: int, h: int, has_audio: bool):
    cmd = [ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{w}x{h}", "-r", str(FPS), "-i", "-"]
    if has_audio:
        cmd += ["-i", str(src), "-map", "0:v", "-map", "1:a", "-c:a", "copy"]
    cmd += ["-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, src), str(out)]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)


def _gauss(x, sigma: float):
    import numpy as np
    if sigma <= 0 or len(x) < 2:
        return x.copy()
    r = int(3 * sigma)
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    pad = np.pad(x, ((r, r), (0, 0)), mode="edge")
    return np.stack([np.convolve(pad[:, c], k, mode="valid") for c in range(x.shape[1])], axis=1)


def level_chains(ffmpeg: str, ffprobe: str, src: Path, out: Path, lengths: list[int], conts: list[bool],
                 ramp: int = 24, window: float = 2.0, strength: float = 1.0,
                 log: Callable[[str], None] | None = None) -> bool:
    """Level every chain of continued segments to its first segment; returns False when nothing to do."""
    try:
        import numpy as np
    except ImportError:  # optional dependency: without numpy the join is simply not colour-levelled
        if log:
            log("[多段] ⚠ 接缝调色跳过：当前 Python 没有 numpy（pip install numpy 后可用）")
        return False
    info = probe(ffprobe, src)
    w, h, n = info["width"], info["height"], info["frames"]
    if not w or w % 2 or h % 2 or n < 2 or not any(conts[1:]):
        return False
    ys, q = w * h, (w * h) // 4
    size = ys + 2 * q
    # pass 1: per-frame Y/U/V mean and Y std (every 4th pixel row/column is plenty)
    stats = []
    dec = _yuv_stream(ffmpeg, src)
    while True:
        buf = dec.stdout.read(size)
        if len(buf) < size:
            break
        f = np.frombuffer(buf, np.uint8)
        y = f[:ys].reshape(h, w)[::4, ::4].astype(np.float64)
        stats.append((y.mean(), f[ys:ys + q].mean(), f[ys + q:].mean(), y.std() + 1e-3))
    dec.stdout.close()
    dec.wait()
    st = np.array(stats)
    n = len(st)
    bounds = np.cumsum([0] + [int(x) for x in lengths]).tolist()
    bounds = [b for b in bounds if b < n] + [n]
    chains, cur = [], [0]
    for i in range(1, len(bounds) - 1):
        if i < len(conts) and conts[i]:
            cur.append(bounds[i])
        else:
            chains.append(cur + [bounds[i]])
            cur = [bounds[i]]
    chains.append(cur + [n])
    scale = np.ones((n, 3))
    offset = np.zeros((n, 3))
    sigma = window * FPS
    for ch in chains:
        a, b = ch[0], ch[-1]
        if len(ch) < 3:          # single segment: no seam, leave it alone
            continue
        mu = st[a:b, :3]
        sd = st[a:b, 3:4]
        ref_mu, ref_sd = st[a:ch[1], :3].mean(0), st[a:ch[1], 3].mean()
        mu_s, sd_s = _gauss(mu, sigma), _gauss(sd, sigma)[:, 0]
        sc = np.ones_like(mu)
        sc[:, 0] = np.clip(1 + strength * (ref_sd / sd_s - 1), 0.85, 1.18)
        off = mu_s - mu_s * sc + strength * (ref_mu - mu_s)
        cmu = mu * sc + off
        for k in ch[1:-1]:
            kk = k - a
            half = (cmu[kk:kk + 2].mean(0) - cmu[max(0, kk - 2):kk].mean(0)) / 2
            for j in range(ramp):
                wgt = 1 - j / ramp
                if kk - 1 - j >= 0:
                    off[kk - 1 - j] += half * wgt
                if kk + j < b - a:
                    off[kk + j] -= half * wgt
        scale[a:b], offset[a:b] = sc, off
        if log:
            seams = [f"{(st[k, 0] - st[k - 1, 0]):+.1f}" for k in ch[1:-1]]
            log(f"[多段] 接缝调色：{len(ch) - 2} 处接缝对齐到本链第一段，原始亮度跳变 {' / '.join(seams)}")
    # pass 2: apply per plane (Y: scale + offset, U/V: offset) with fixed dither
    dither = np.random.default_rng(0).random(size, dtype=np.float32)
    dec = _yuv_stream(ffmpeg, src)
    enc = _yuv_encoder(ffmpeg, src, out, w, h, info["has_audio"])
    try:
        for i in range(n):
            buf = dec.stdout.read(size)
            if len(buf) < size:
                break
            f = np.frombuffer(buf, np.uint8).astype(np.float32)
            if scale[i, 0] != 1.0 or offset[i].any():
                f[:ys] = f[:ys] * np.float32(scale[i, 0]) + np.float32(offset[i, 0])
                f[ys:ys + q] += np.float32(offset[i, 1])
                f[ys + q:] += np.float32(offset[i, 2])
            enc.stdin.write(np.clip(f + dither, 0, 255).astype(np.uint8).tobytes())
    finally:
        enc.stdin.close()
        dec.stdout.close()
        dec.wait()
        err = enc.stderr.read()
        enc.wait()
    if enc.returncode != 0:
        raise RuntimeError("接缝调色失败：" + err.decode("utf-8", "replace")[-300:])
    return True


# RIFE runs in ComfyUI's python (Studio's embedded python has no torch) with the RIFE 4.26 weights of the
# comfyui-frame-interpolation node pack; the bridge script itself lives next to this file (seq_bridge.py).
# Found next to any ComfyUI models folder Studio already knows about, or set TELA_RIFE_PYTHON / TELA_RIFE_VFI_DIR.
_VFI_NAMES = ("comfyui-frame-interpolation", "ComfyUI-Frame-Interpolation")


def find_rife(model_roots: list[Any] | None = None) -> tuple[str, str]:
    """(python.exe, frame-interpolation dir) or ("", "") when RIFE is not installed anywhere we can see."""
    py, vfi = os.environ.get("TELA_RIFE_PYTHON", ""), os.environ.get("TELA_RIFE_VFI_DIR", "")
    if py and vfi:
        return py, vfi
    for root in model_roots or []:
        try:
            comfy = Path(str(root)).resolve().parent  # <ComfyUI>/models -> <ComfyUI>
        except OSError:
            continue
        nodes = comfy / "custom_nodes"
        found_vfi = vfi or next((str(nodes / n) for n in _VFI_NAMES if (nodes / n / "ckpts" / "rife" / "rife426.pth").is_file()), "")
        if not found_vfi:
            continue
        exe = "python.exe" if os.name == "nt" else "bin/python"
        cands = [py] if py else [str(comfy.parent / d / exe) for d in ("python_embeded", "python", "venv", ".venv")] + \
            [str(comfy / d / exe) for d in ("venv", ".venv")]
        found_py = next((c for c in cands if c and Path(c).is_file()), "")
        if found_py:
            return found_py, found_vfi
    return "", ""


def bridge_seams(ffmpeg: str, src: Path, out: Path, seams: list[int], k: int = 2,
                 log: Callable[[str], None] | None = None, model_roots: list[Any] | None = None) -> bool:
    script = Path(__file__).with_name("seq_bridge.py")
    if not seams:
        return False
    rife_py, rife_vfi = find_rife(model_roots)
    if not rife_py:
        if log:
            log("[多段] ⚠ 接缝补帧跳过：没找到 ComfyUI 的 RIFE（需要 comfyui-frame-interpolation 和 rife426.pth；"
                "也可用环境变量 TELA_RIFE_PYTHON / TELA_RIFE_VFI_DIR 指定）")
        return False
    p = subprocess.run([rife_py, "-I", str(script), "--ffmpeg", ffmpeg, "--vfi", rife_vfi, "--k", str(k),
                        "--seams", ",".join(str(x) for x in seams), str(src), str(out)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace",
                       env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    if p.returncode != 0 or not out.is_file():
        if log:
            log("[多段] ⚠ 接缝补帧失败，用未补帧的版本：" + (p.stderr or p.stdout or "")[-300:])
        return False
    if log:
        log(f"[多段] 接缝补帧：{(p.stdout or '').strip()}")
    return True


def concat_clips(ffmpeg: str, ffprobe: str, clips: list[Path], out: Path) -> Path:
    if not clips:
        raise RuntimeError("没有可拼接的段")
    infos = [probe(ffprobe, c) for c in clips]
    w, h = infos[0]["width"], infos[0]["height"]
    cmd = [ffmpeg, "-v", "error", "-y"]
    for c in clips:
        cmd += ["-i", str(c)]
    parts = []
    for i, inf in enumerate(infos):
        parts.append(f"[{i}:v]scale={w}:{h}:flags=lanczos,setsar=1,fps={FPS}[v{i}]")
        if inf["has_audio"]:
            parts.append(f"[{i}:a]aresample=32000,aformat=channel_layouts=stereo[a{i}]")
        else:
            parts.append(f"anullsrc=r=32000:cl=stereo,atrim=end={max(0.05, inf['frames'] / FPS):.6f}[a{i}]")
    parts.append("".join(f"[v{i}][a{i}]" for i in range(len(clips))) + f"concat=n={len(clips)}:v=1:a=1[v][a]")
    cmd += ["-filter_complex", ";".join(parts), "-map", "[v]", "-map", "[a]",
            "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, clips[0]), "-c:a", "aac", "-b:a", "256k", str(out)]
    _run(cmd)
    return out


# ----------------------------------------------------------------------------- command injection

_DROP_PAIRS = {"--audio", "--window-frames", "--window-overlap", "--window-rope", "--window-blend",
               "--latent-upscaler", "--first-frame", "--canvas", "--mask", "--denoise"}


def inject_cmd(cmd: list[str], inj: dict[str, Any]) -> list[str]:
    """Rewrite a compiled tela command for one segment (drop flags we own, append ours)."""
    drop = set(inj.get("drop") or [])
    out: list[str] = []
    i = 0
    while i < len(cmd):
        tok = cmd[i]
        if tok in drop and tok in _DROP_PAIRS and i + 1 < len(cmd):
            i += 2
            continue
        out.append(tok)
        i += 1
    tail: list[str] = []
    for ref in inj.get("extra_refs") or []:
        tail += ["--ref", ref]
    if inj.get("canvas"):
        tail += ["--canvas", inj["canvas"], "--mask", inj["mask"], "--denoise", "1.0"]
    if inj.get("audio"):
        tail += ["--audio", inj["audio"]]
    # keep "-o <path>" and "--prompt" positions irrelevant for tela; append before -o for readability
    if "-o" in out:
        k = out.index("-o")
        return out[:k] + tail + out[k:]
    return out + tail


# ----------------------------------------------------------------------------- sequence runner

def _final_size(req: Any, resolve_video_size: Callable[..., str]) -> str:
    """Size a continued segment renders at when the latent upscaler has to be skipped (#349)."""
    base = resolve_video_size(req.aspect, req.mp, req.size)
    lsize = str(getattr(req, "latent_upscaler_size", "") or "").strip()
    if lsize and "x" in lsize:
        return lsize
    return base  # SelfLift style: the canvas already is the output size


class _Progress:
    """Live state of a 多段 run for the cards: <project>/progress.json, read by /api/seq/status."""

    def __init__(self, path: Path, segs: list[dict[str, Any]]) -> None:
        import time
        self.path = path
        now = time.time()
        self.d: dict[str, Any] = {"running": True, "stage": "segments", "current": "", "started": now, "updated": now,
                                  "error": "", "final": "",
                                  "segs": {safe_id(x.get("id") or f"s{i + 1}"): {"state": "queued" if x.get("run", True) else "idle"}
                                           for i, x in enumerate(segs)}}
        self.flush()

    def flush(self) -> None:
        import time
        self.d["updated"] = time.time()
        try:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.d, ensure_ascii=False), encoding="utf-8")
            tmp.replace(self.path)
        except OSError:
            pass

    def seg(self, sid: str, state: str, **kw: Any) -> None:
        import time
        e = self.d["segs"].setdefault(sid, {})
        if state == "running":
            e["t0"] = time.time()
            self.d["current"] = sid
        elif "t0" in e and state in ("rendered", "error"):
            e["secs"] = round(time.time() - e["t0"], 1)
        e["state"] = state
        e.update(kw)
        self.flush()

    def stage(self, stage: str) -> None:
        self.d["stage"] = stage
        self.d["current"] = ""
        self.flush()

    def finish(self, error: str = "", final: str = "") -> None:
        self.d.update(running=False, stage="error" if error else "done", error=error[:300], final=final, current="")
        for e in self.d["segs"].values():
            if e.get("state") in ("queued", "running"):
                e["state"] = ("canceled" if error == "canceled" else "error") if (error and e.get("state") == "running") else "idle"
        self.flush()


def seg_takes(entry: dict[str, Any]) -> tuple[list[dict[str, Any]], str]:
    """Every kept version of one segment + the key of the one on the main line.

    Old manifests (one result per segment) become a single take whose key is its fingerprint, so the
    fingerprints of the segments after it (they include the previous segment's key) do not change.
    """
    takes = [t for t in (entry.get("takes") or []) if isinstance(t, dict) and t.get("key")]
    if not takes and entry.get("raw"):
        takes = [{"key": entry.get("fp") or "legacy", "fp": entry.get("fp") or "", "raw": entry.get("raw"),
                  "body": entry.get("body") or "", "body_key": entry.get("body_key") or "",
                  "ctx": entry.get("ctx", 0), "frames": entry.get("frames", 0)}]
    # every version keeps the number it was born with (#1, #2, ...), so deleting one never renumbers the others
    top = max((int(t.get("no") or 0) for t in takes), default=0)
    for t in takes:
        if not t.get("no"):
            top += 1
            t["no"] = top
    active = str(entry.get("active") or (takes[-1]["key"] if takes else ""))
    return takes, active


def _drop_take_files(t: dict[str, Any]) -> None:
    for key in ("raw", "body"):
        p = str(t.get(key) or "")
        if p:
            for f in (Path(p), Path(p).with_suffix(".meta.json")):
                try:
                    f.unlink(missing_ok=True)
                except OSError:
                    pass
    raw = str(t.get("raw") or "")
    if raw:
        try:
            poster_path(Path(raw)).unlink(missing_ok=True)
        except OSError:
            pass


# ---- 故事板树谱: one still per version, made on first use, next to its raw clip (goes away with it)
_POSTER_LOCK = threading.Semaphore(2)


def poster_path(raw: Path) -> Path:
    return raw.with_name(raw.stem + "_poster.jpg")


def take_poster(proj_dir: Path, ffmpeg: str, sid: str, key: str) -> Path | None:
    """The middle picture of a version, small. None when the version or its file is gone."""
    man_p = proj_dir / "manifest.json"
    try:
        entry = json.loads(man_p.read_text(encoding="utf-8")).get(sid)
    except (OSError, json.JSONDecodeError):
        return None
    t = next((x for x in seg_takes(entry)[0] if x["key"] == key), None) if isinstance(entry, dict) else None
    raw = Path(str((t or {}).get("raw") or ""))
    if not t or not raw.is_file():
        return None
    out = poster_path(raw)
    if out.is_file():
        return out
    with _POSTER_LOCK:
        if out.is_file():
            return out
        tmp = out.with_name(f"{out.stem}.{uuid.uuid4().hex[:8]}.tmp.jpg")
        at = max(0.0, int(t.get("frames") or 0) / 2 / FPS)
        try:
            _run([ffmpeg, "-y", "-v", "error", "-ss", f"{at:.3f}", "-i", str(raw), "-frames:v", "1",
                  "-vf", "scale=360:360:force_original_aspect_ratio=decrease", "-q:v", "4", str(tmp)])
            tmp.replace(out)
        except (RuntimeError, OSError):
            tmp.unlink(missing_ok=True)
    return out if out.is_file() else None


def apply_route(proj_dir: Path, ffmpeg: str, segs: list[dict[str, Any]], keep_tail: bool) -> dict[str, Any]:
    """Put one storyboard route on the main line in one go: each card's version, its in/out point on that route, and
    its film part cut the way this route needs it (a card shared by two routes may join its neighbours differently).

    segs: the route's cards in order, {id, key, seconds, continue_prev, continue_next, ctx, ctx_next, trim?}.
    trim = [in, out] sets the version's points (None = cleared); left out, they stay as they are. Nothing is rendered.
    """
    man_p = proj_dir / "manifest.json"
    manifest = json.loads(man_p.read_text(encoding="utf-8")) if man_p.is_file() else {}
    n = len(segs)
    heads, tails = seam_plan(segs)
    chosen: list[dict[str, Any] | None] = []
    for s in segs:
        entry = manifest.get(safe_id(s.get("id")))
        takes, active = seg_takes(entry) if isinstance(entry, dict) else ([], "")
        takes = [t for t in takes if Path(str(t.get("raw") or "")).is_file()]
        chosen.append(next((t for t in takes if t["key"] == s.get("key")), None)
                      or next((t for t in takes if t["key"] == active), takes[-1] if takes else None))
        if takes:
            entry["takes"] = takes
    outs: dict[int, int | None] = {}
    recut = 0
    try:
        for i in seq_order(segs):
            t, s = chosen[i], segs[i]
            if not t:
                continue
            if isinstance(s.get("trim"), (list, tuple)) and len(s["trim"]) == 2:
                for k, v in zip(("in_f", "out_f"), s["trim"]):
                    if v is None:
                        t.pop(k, None)
                    else:
                        t[k] = max(0, int(v))
            frames = int(t.get("frames") or 0)
            linked = (not heads[i] or chosen[i - 1]) and (tails[i] is None or chosen[tails[i]])
            if frames and linked:  # a neighbour without a clip yet: leave the film part as it was made
                ch = snap_ctx(s.get("ctx") or 22) if heads[i] else 0
                ct = snap_ctx(s.get("ctx_next") or 22) if tails[i] is not None else 0
                srcs = ([src_key(chosen[i - 1]) + (f"@{outs[i - 1]}" if outs.get(i - 1) is not None else "")] if heads[i] else []) + \
                       ([src_key(chosen[tails[i]])] if tails[i] is not None else [])
                need_start = i in tails
                want = frames if t.get("clip") else int(round(max(0.5, float(s.get("seconds") or 5.0)) * FPS))
                span0 = body_span(frames, ch, ct, want, keep_tail,
                                  need_start=need_start, need_end=i + 1 < n and heads[i + 1])
                locks = [bool(ch > 0 or need_start), bool(ct > 0)]
                a, b = trim_span(span0, t, lock_start=locks[0], lock_end=locks[1])
                if b > a:
                    body = Path(str(t.get("body") or "")) if t.get("body") else Path(t["raw"]).with_name(Path(t["raw"]).stem + "_body.mp4")
                    if not body.is_file() or str(t.get("body_key") or "").split(":")[:2] != [str(a), str(b)]:
                        trim_clip(ffmpeg, Path(t["raw"]), body, a, None, end_frame=b)
                        recut += 1
                    prev = srcs[0] if len(srcs) == 1 else srcs
                    t.update(body=str(body), body_key=f"{a}:{b}:{json.dumps(prev) if srcs else ''}", ctx=ch or ct,
                             span0=list(span0), span=[a, b], locks=locks)
                    outs[i] = b if t.get("out_f") is not None and not locks[1] and b < span0[1] else None
            manifest[safe_id(s.get("id"))].update(
                active=t["key"], fp=t.get("fp", ""), raw=t["raw"], body=t.get("body", ""), body_key=t.get("body_key", ""),
                ctx=t.get("ctx", 0), frames=t.get("frames", 0))
    finally:  # what is cut already must be on record, also when a later one failed
        if manifest:
            tmp = man_p.with_suffix(".tmp")
            tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
            tmp.replace(man_p)
    return {"active": {safe_id(s.get("id")): t["key"] for s, t in zip(segs, chosen) if t}, "recut": recut}


def select_take(proj_dir: Path, sid: str, key: str) -> dict[str, Any]:
    """Put another kept version of a segment on the main line (the next run re-renders what continues from it)."""
    man_p = proj_dir / "manifest.json"
    manifest = json.loads(man_p.read_text(encoding="utf-8")) if man_p.is_file() else {}
    entry = manifest.get(sid)
    if not isinstance(entry, dict):
        raise ValueError("这一段还没有出过片")
    takes, _ = seg_takes(entry)
    t = next((t for t in takes if t["key"] == key), None)
    if not t or not Path(str(t.get("raw") or "")).is_file():
        raise ValueError("这个版本的文件已经不在了")
    entry.update(takes=takes, active=key, fp=t.get("fp", ""), raw=t["raw"], body=t.get("body", ""),
                 body_key=t.get("body_key", ""), ctx=t.get("ctx", 0), frames=t.get("frames", 0))
    man_p.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    return t


def _take_outputs(videos_dir: Path, raws: set[str]) -> list[Path]:
    """Clips 出片 copied into videos/ from these versions (matched by the version's raw file in their .meta.json)."""
    found: list[Path] = []
    if not raws or not videos_dir.is_dir():
        return found
    for meta_p in videos_dir.rglob("*.meta.json"):
        if "段" not in meta_p.name:
            continue
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        clip = meta_p.with_name(meta_p.name[: -len(".meta.json")] + ".mp4")
        tk = meta.get("seq_take") if isinstance(meta, dict) else None
        if isinstance(tk, dict):
            hit = str(tk.get("raw") or "") in raws
        else:  # clips made before seq_take existed: the result list holds every segment; the name says which one
            hit = any(isinstance(r, dict) and str(r.get("raw") or "") in raws and f"第{int(r.get('index', -9)) + 1}段" in clip.stem
                      for r in (meta.get("seq_segments") or []) if isinstance(meta, dict))
        if hit:
            found.append(clip)
    return found


def take_children(manifest: dict[str, Any], keys: set[str]) -> list[tuple[str, dict[str, Any]]]:
    """Every version (in any segment) made by continuing from one of `keys`, and from those, and so on."""
    out: list[tuple[str, dict[str, Any]]] = []
    seen = set(keys)
    frontier = set(keys)
    while frontier:
        nxt: set[str] = set()
        for sid, e in manifest.items():
            if not isinstance(e, dict):
                continue
            for t in seg_takes(e)[0]:
                if t["key"] not in seen and any(s["key"] in frontier for s in take_srcs(t)):
                    seen.add(t["key"])
                    nxt.add(t["key"])
                    out.append((sid, t))
        frontier = nxt
    return out


def delete_take(proj_dir: Path, videos_dir: Path, sid: str, key: str, cascade: bool) -> dict[str, Any]:
    """Delete one version of a segment: its cached files and the clips 出片 made from it.

    cascade=True also deletes every version that continues from it (in the following segments, recursively);
    otherwise those are kept and remember the number of the version they came from, so the UI can say it is gone.
    If a deleted version was on the main line, the newest remaining version of that segment takes its place.
    """
    man_p = proj_dir / "manifest.json"
    manifest = json.loads(man_p.read_text(encoding="utf-8")) if man_p.is_file() else {}
    for e in manifest.values():  # old one-result entries become a takes list, so numbers and marks stick
        if isinstance(e, dict):
            e["takes"] = seg_takes(e)[0]
    entry = manifest.get(sid)
    if not isinstance(entry, dict):
        raise ValueError("这一段还没有出过片")
    target = next((t for t in seg_takes(entry)[0] if t["key"] == key), None)
    if not target:
        raise ValueError("这个版本已经不在了")
    # another version with the same ends carries on for the segments made from this one
    name = src_key(target)
    twin = any(t["key"] != key and src_key(t) == name for t in seg_takes(entry)[0])
    children = [] if twin else take_children(manifest, {key, name})
    doomed: dict[str, set[str]] = {sid: {key}}
    if cascade:
        for csid, t in children:
            doomed.setdefault(csid, set()).add(t["key"])
    raws: set[str] = set()
    deleted: list[dict[str, Any]] = []
    main_changed: list[str] = []
    for dsid, dkeys in doomed.items():
        e = manifest.get(dsid)
        if not isinstance(e, dict):
            continue
        takes, active = seg_takes(e)
        keep = []
        for t in takes:
            if t["key"] in dkeys:
                raws.add(str(t.get("raw") or ""))
                _drop_take_files(t)
                deleted.append({"seg_id": dsid, "no": t.get("no")})
            else:
                keep.append(t)
        keep = [t for t in keep if Path(str(t.get("raw") or "")).is_file()]
        if not keep:
            manifest.pop(dsid, None)
            main_changed.append(dsid)
            continue
        if active in dkeys or not any(t["key"] == active for t in keep):
            new = keep[-1]
            e.update(active=new["key"], fp=new.get("fp", ""), raw=new["raw"], body=new.get("body", ""),
                     body_key=new.get("body_key", ""), ctx=new.get("ctx", 0), frames=new.get("frames", 0))
            main_changed.append(dsid)
        e["takes"] = keep
    if not cascade:
        # the kept children remember which version they came from (its key is gone from every segment now)
        for csid, t in children:
            for kt in seg_takes(manifest.get(csid) or {})[0]:
                if kt["key"] != t["key"]:
                    continue
                if kt.get("prev_key") in (key, name):
                    kt["prev_sid"], kt["prev_no"] = sid, target.get("no")
                for s in kt.get("srcs") or []:
                    if isinstance(s, dict) and s.get("key") in (key, name):
                        s["sid"], s["no"] = sid, target.get("no")
    outs = []
    for clip in _take_outputs(videos_dir, raws - {""}):
        for f in (clip, clip.with_suffix(".meta.json")):
            try:
                f.unlink(missing_ok=True)
            except OSError:
                pass
        outs.append(clip.name)
    man_p.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"deleted": deleted, "outputs": outs, "main_changed": main_changed}


def seam_plan(segs: list[dict[str, Any]]) -> tuple[list[bool], list[int | None]]:
    """What each segment hangs on: heads[i] = it opens on the previous one's ending; tails[i] = index of the segment
    whose opening it ends on (the next one, or the first one for a closing 闭环 segment), None = free ending.
    An imported clip is finished material: others can hang on it, it hangs on nothing."""
    n = len(segs)
    made = [str(s.get("type") or "").lower() != "clip" for s in segs]
    heads = [made[i] and bool(s.get("continue_prev")) and i > 0 for i, s in enumerate(segs)]
    tails = [None if not made[i] else i + 1 if s.get("continue_next") and i + 1 < n else
             0 if s.get("continue_loop") and i == n - 1 and i > 0 else None for i, s in enumerate(segs)]
    return heads, tails


def seq_order(segs: list[dict[str, Any]]) -> list[int]:
    """Render order: a segment comes after every neighbour it continues from (↓ head and/or ↑ tail), else in film
    order. Raises on a seam set both ways (the two segments would wait for each other)."""
    n = len(segs)
    heads, tails = seam_plan(segs)
    for i in range(n - 1):
        if tails[i] == i + 1 and heads[i + 1]:
            raise RuntimeError(f"第 {i + 1} 段设了倒接第 {i + 2} 段，第 {i + 2} 段又承接第 {i + 1} 段，互相等对方，没法出片")
    order: list[int] = []
    left = list(range(n))
    while left:
        placed = set(order)
        ready = [i for i in left if (not heads[i] or i - 1 in placed) and (tails[i] is None or tails[i] in placed)]
        if not ready:
            raise RuntimeError("这几段的接缝绕成了一圈，互相等对方，没法出片")
        order += ready
        left = [i for i in left if i not in ready]
    return order


def body_span(frames: int, ch: int, ct: int, want: int, keep_tail: bool, *, need_start: bool, need_end: bool) -> tuple[int, int]:
    """Frames [start, end) of a segment that go into the film.

    The locked head (``ch``) and tail (``ct``) belong to the neighbours, so they are always dropped. The rest is cut
    to ``want`` frames unless ``keep_tail``, but an end that joins a neighbour seamlessly is never cut: the start
    after a locked head / when the previous segment is our Before (``need_start``), the end before a locked tail /
    when the next segment continues from our last frames (``need_end``). Both ends fixed (a Bridge) = no cut.
    """
    start, end = ch, frames - ct
    fixed_start = need_start or ch > 0
    fixed_end = need_end or ct > 0
    if keep_tail or (fixed_start and fixed_end) or end - start <= want:
        return start, end
    if fixed_end:
        return end - want, end
    return start, start + want


def trim_span(span0: tuple[int, int], t: dict[str, Any], *, lock_start: bool, lock_end: bool) -> tuple[int, int]:
    """A version's in/out points (frames of its raw clip) cut its film span further. An end that is locked to a
    neighbour's frames (a Before's start / a locked tail) keeps its place, or the seam would no longer match."""
    s, e = int(span0[0]), int(span0[1])
    i, o = t.get("in_f"), t.get("out_f")
    if i is not None and not lock_start:
        s = max(s, min(int(i), e - 1))
    if o is not None and not lock_end:
        e = min(e, max(int(o), s + 1))
    return s, e


def _span0_of(t: dict[str, Any]) -> tuple[int, int] | None:
    if isinstance(t.get("span0"), list) and len(t["span0"]) == 2:
        return int(t["span0"][0]), int(t["span0"][1])
    try:  # versions made before in/out points: their body is exactly the untrimmed span
        a, b = str(t.get("body_key") or "").split(":")[:2]
        return int(a), int(b)
    except ValueError:
        return None


def set_take_trim(proj_dir: Path, ffmpeg: str, sid: str, key: str, in_f: int | None, out_f: int | None) -> dict[str, Any]:
    """Set (None = clear) one version's in/out point and re-cut its film part now. The raw clip is never touched,
    so clearing the points brings the whole version back; what continues from it re-renders on the next run."""
    man_p = proj_dir / "manifest.json"
    manifest = json.loads(man_p.read_text(encoding="utf-8")) if man_p.is_file() else {}
    entry = manifest.get(sid)
    if not isinstance(entry, dict):
        raise ValueError("这一段还没有出过片")
    takes, active = seg_takes(entry)
    t = next((x for x in takes if x["key"] == key), None)
    raw = Path(str((t or {}).get("raw") or ""))
    if not t or not raw.is_file():
        raise ValueError("这个版本的文件已经不在了")
    span0 = _span0_of(t)
    if span0 is None:
        raise ValueError("这个版本缺少片段范围记录，请先重新运行一次（参数不变会直接用缓存）")
    for k, v in (("in_f", in_f), ("out_f", out_f)):
        if v is None:
            t.pop(k, None)
        else:
            t[k] = max(0, int(v))
    locks = t.get("locks") or [False, False]
    s, e = trim_span(span0, t, lock_start=bool(locks[0]), lock_end=bool(locks[1]))
    body = Path(str(t.get("body") or "")) if t.get("body") else raw.with_name(raw.stem + "_body.mp4")
    trim_clip(ffmpeg, raw, body, s, None, end_frame=e)
    tail = ":".join(str(t.get("body_key") or "::").split(":")[2:])
    t.update(body=str(body), body_key=f"{s}:{e}:{tail}", span=[s, e])
    entry["takes"] = takes
    if active == key:
        entry.update(body=str(body), body_key=t["body_key"])
    man_p.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    return {"span": [s, e], "span0": list(span0), "in_f": t.get("in_f"), "out_f": t.get("out_f")}


def src_key(t: dict[str, Any]) -> str:
    """The name the segments continuing from this version know it by. A version with a moment redrawn still ends (and
    opens) on the same frames, so it goes by the version it was made from and nothing after it has to run again."""
    return str(t.get("like") or t["key"])


def take_srcs(t: dict[str, Any]) -> list[dict[str, Any]]:
    """The versions one version was made from: [{key, sid, no, dir}] (older versions recorded only one, as prev_*)."""
    if isinstance(t.get("srcs"), list):
        return [s for s in t["srcs"] if isinstance(s, dict) and s.get("key")]
    if t.get("prev_key"):
        return [{"key": t["prev_key"], "sid": t.get("prev_sid", ""), "no": t.get("prev_no", 0), "dir": ""}]
    return []


def run_sequence(req: Any, cfg: dict[str, Any], doc: dict[str, Any], deps: dict[str, Any]) -> dict[str, Any]:
    seq = dict(req.seq or {})
    proj_dir = deps["output_dir"] / SEQ_SUBDIR / safe_id(seq.get("project_id"))
    proj_dir.mkdir(parents=True, exist_ok=True)
    prog = _Progress(proj_dir / "progress.json", [s for s in (seq.get("segments") or []) if isinstance(s, dict)])
    try:
        res = _run_sequence(req, cfg, doc, deps, prog)
    except BaseException as exc:
        canceled = deps.get("canceled")
        if callable(canceled) and canceled():
            prog.finish(error="canceled")
        else:
            msg = str(exc) or exc.__class__.__name__
            # worker failures carry the whole tela command line; keep only the reason after it
            tail = [ln.strip() for ln in msg.splitlines() if ln.strip()]
            short = tail[-1] if len(tail) > 1 else msg
            if ".exe " in short or " --" in short:
                short = short.split("：")[0] + "（详情见日志）"
            prog.finish(error=short[:300])
        raise
    prog.finish(final=str(res.get("name") or ""))
    return res


def _ref_size(path: str, size: str) -> str:
    """The 参考图尺寸 of a segment as tela takes it. 512 / 768 / 1024 are the picture's short side in pixels (never
    enlarged); tela has no such form, so they become the area that gives it."""
    if not size.isdigit():
        return size
    info = probe_media_file(Path(path))
    w, h = int(info.get("width") or 0), int(info.get("height") or 0)
    if w <= 0 or h <= 0:
        return "match"
    k = min(1.0, int(size) / min(w, h))
    return f"{max(0.001, w * h * k * k / 1048576):.3f}mp"


def _seg_refs(ffmpeg: str, seg: dict[str, Any], no: int, media_dir: Path) -> tuple[list[str], list[Any]]:
    """A segment's references as tela arguments, and what they add to its fingerprint (images / videos / audios keep
    their own numbering, in this order)."""
    items: list[str] = []
    stamps: list[Any] = []
    for r in seg.get("refs") or []:
        kind = str(r.get("kind") or "image")
        path = str(r.get("path") or "").strip()
        if not path:
            continue
        if not Path(path).is_file():
            raise RuntimeError(f"第 {no} 段素材不存在：{path}")
        if kind == "image":
            size = str(r.get("size") or "match").strip() or "match"
            items.append(f"{path}:{_ref_size(path, size)}")
        else:
            items.append(trim_media(ffmpeg, path, r.get("start"), r.get("end"), kind, media_dir))
        stamps.append([kind, path, _file_stamp(path), r.get("start"), r.get("end"), r.get("size")])
    return items, stamps


_OV_KEYS = ("lora", "lora_strength", "lora_mode", "extra_loras", "sampler", "steps", "cfg", "knots", "shift", "seed")


def _latent_guard(upd: dict[str, Any], base: Any, seg: dict[str, Any], deps: dict[str, Any]) -> str:
    """Rendering onto a canvas with its sound locked: switch the latent upscaler off where tela refuses it. Returns why.

    tela < 0.5.26 refuses the overlap audio lock with the latent upscaler (#460); 0.5.26 accepts it, but with
    --canvas/--mask only in a two-stage mode (split or refine), so upscale_only still skips it."""
    mode = str(upd.get("latent_upscaler_mode") or getattr(base, "latent_upscaler_mode", "split") or "split")
    name = str(upd.get("latent_upscaler") or getattr(base, "latent_upscaler", "") or "").lower()
    if name in ("", "off", "none") or str(seg.get("upscale") or "inherit") == "off":
        return ""
    if deps.get("latent_audio_window") and not (mode == "upscale_only" and name != "same_size"):
        return ""
    upd["latent_upscaler"] = "off"
    upd["aspect"] = "custom"
    upd["size"] = _final_size(base, deps["resolve_video_size"])
    return ("潜空间二采的「只放大不重采」不能用在承接段" if deps.get("latent_audio_window")
            else "tela 还不允许潜空间二采和承接段的声音锁定同时用（tela#460）")


def _keep_render(res: dict[str, Any], proj_dir: Path) -> Path:
    """Move a finished render (and its info) out of videos/ into the project."""
    tmp = Path(res["path"])
    out = proj_dir / tmp.name
    shutil.move(str(tmp), str(out))
    meta = tmp.with_suffix(".meta.json")
    if meta.is_file():
        shutil.move(str(meta), str(out.with_suffix(".meta.json")))
    try:
        tmp.parent.rmdir()
        tmp.parent.parent.rmdir()
    except OSError:
        pass
    return out


def _add_take(takes: list[dict[str, Any]], t: dict[str, Any], held: set[str]) -> None:
    """Add a version under a key of its own; the oldest ones nobody shows go when there are too many."""
    keys = {x["key"] for x in takes}
    key = t["fp"] if t["fp"] not in keys else f"{t['fp']}#{len(takes) + 1}"
    while key in keys:
        key += "+"
    t.update(key=key, no=max((int(x.get("no") or 0) for x in takes), default=0) + 1, at=int(time.time()))
    takes.append(t)
    while len(takes) > MAX_TAKES:
        old = next((x for x in takes if x["key"] not in held and x["key"] != key), None)
        if old is None:
            break
        takes.remove(old)
        _drop_take_files(old)


# ---- 导入现成视频当一段
def project_size(manifest: dict[str, Any], ffprobe: str = "") -> tuple[int, int] | None:
    """Picture size of the project's rendered versions (None: nothing rendered yet)."""
    for e in manifest.values():
        for t in reversed(seg_takes(e)[0]) if isinstance(e, dict) else []:
            if t.get("clip"):
                continue
            if t.get("size"):
                return int(t["size"][0]), int(t["size"][1])
            if ffprobe and Path(str(t.get("raw") or "")).is_file():  # made before versions recorded their size
                i = probe(ffprobe, Path(t["raw"]))
                if i["width"]:
                    return int(i["width"]), int(i["height"])
    return None


def ensure_clip_take(ffmpeg: str, ffprobe: str, proj_dir: Path, manifest: dict[str, Any], seg: dict[str, Any], no: int,
                     size: str, held: set[str]) -> tuple[dict[str, Any], bool]:
    """The version of an imported clip card: its file cut to [start, end), at 24 fps and the project's picture size
    (filled and cropped, never bars). Made once, reused while the file and the cut stay the same. Returns (take, made)."""
    clip = seg.get("clip") if isinstance(seg.get("clip"), dict) else {}
    src = str(clip.get("path") or "").strip()
    if not src or not Path(src).is_file():
        raise RuntimeError(f"第 {no} 段是导入的视频，但视频文件不存在：{src or '未选择'}")
    start, end = float(clip.get("start") or 0.0), clip.get("end")
    fp = fingerprint(["clip", _file_stamp(src), Path(src).name, round(start, 3), None if end in (None, "") else round(float(end), 3)])
    sid = safe_id(seg.get("id") or f"s{no}")
    takes = [t for t in seg_takes(manifest.get(sid) or {})[0] if Path(str(t.get("raw") or "")).is_file()]
    same = [t for t in takes if t.get("fp") == fp]
    if same:
        return same[-1], False
    wh = project_size(manifest, ffprobe)
    if wh is None:
        m = re.fullmatch(r"\s*(\d+)\s*x\s*(\d+)\s*", str(size or ""))
        info = {} if m else probe(ffprobe, Path(src))
        wh = (int(m[1]), int(m[2])) if m else (int(info["width"]) // 2 * 2, int(info["height"]) // 2 * 2)
    w, h = wh
    if w < 2 or h < 2:
        raise RuntimeError(f"第 {no} 段：读不出这个视频的画面")
    out = proj_dir / f"clip{no:02d}_{fp[:8]}_{int(time.time()) % 100000:05d}.mp4"
    proj_dir.mkdir(parents=True, exist_ok=True)
    cmd = [ffmpeg, "-v", "error", "-y", "-ss", f"{start:.3f}"]
    if end not in (None, ""):
        cmd += ["-t", f"{max(0.05, float(end) - start):.3f}"]
    cmd += ["-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-vf",
            f"fps={FPS},scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,crop={w}:{h},setsar=1",
            "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, src),
            "-c:a", "aac", "-b:a", "256k", "-ar", "32000", "-ac", "2", str(out)]
    _run(cmd)
    n = int(probe(ffprobe, out)["frames"])
    if n < 5:
        out.unlink(missing_ok=True)
        raise RuntimeError(f"第 {no} 段：导入的视频太短（{n} 帧），至少要 5 帧")
    take = {"fp": fp, "raw": str(out), "clip": True, "frames": n, "size": [w, h], "srcs": [], "ctx": 0,
            "prev_sid": "", "prev_no": 0, "prev_key": "", "seed": None, "ui_snap": seg.get("ui_snap")}
    _add_take(takes, take, held)
    manifest[sid] = {**(manifest.get(sid) or {}), "takes": takes}
    return take, True


def import_clip(ffmpeg: str, ffprobe: str, proj_dir: Path, seg: dict[str, Any], no: int, size: str) -> dict[str, Any]:
    """Import a clip card right away, without a run. Returns its version."""
    man_p = proj_dir / "manifest.json"
    manifest = json.loads(man_p.read_text(encoding="utf-8")) if man_p.is_file() else {}
    t, _ = ensure_clip_take(ffmpeg, ffprobe, proj_dir, manifest, seg, no, size, set())
    if not t.get("body") or not Path(str(t["body"])).is_file():
        body = Path(t["raw"]).with_name(Path(t["raw"]).stem + "_body.mp4")
        a, b = trim_span((0, int(t["frames"])), t, lock_start=False, lock_end=False)
        trim_clip(ffmpeg, Path(t["raw"]), body, a, None, end_frame=b)
        t.update(body=str(body), body_key=f"{a}:{b}:", span0=[0, int(t["frames"])], span=[a, b], locks=[False, False])
    e = manifest[safe_id(seg.get("id") or f"s{no}")]
    e.update(active=t["key"], fp=t["fp"], raw=t["raw"], body=t["body"], body_key=t["body_key"], ctx=0, frames=t["frames"])
    tmp = man_p.with_suffix(".tmp")
    tmp.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(man_p)
    return t


# ---- 重拍片刻 / 整段精修
def redo_span(a: int, b: int, total: int) -> tuple[int, int]:
    """[a, b) widened to the 17-frame steps the model works in (…, 5, 22, 39, …; the clip's own ends count too)."""
    a, b = max(0, min(int(a), total - 1)), max(1, min(int(b), total))
    lo = 0 if a < 5 else 5 + (a - 5) // 17 * 17
    hi = 5 if b <= 5 else 5 + -(-(b - 5) // 17) * 17
    return lo, min(total, max(hi, lo + 1))


def redo_keeps_ends(a: int, b: int, total: int, head: int) -> bool:
    """The seams still hold: the last and the first 22 frames (what a neighbour is joined to) were not redrawn. A locked
    head belongs to the previous segment, nobody continues from it."""
    return b <= total - 22 and (a >= 22 or head > 0)


def _run_redo(req: Any, base: Any, seq: dict[str, Any], segs: list[dict[str, Any]], manifest: dict[str, Any], man_p: Path,
              cfg: dict[str, Any], doc: dict[str, Any], deps: dict[str, Any], prog: _Progress) -> dict[str, Any]:
    """Redraw part of one version onto itself, as a new version of the same segment: strength 1 makes the picked
    frames anew (重拍片刻), a low strength keeps them and only cleans them up (精修). Sound stays as it is."""
    ffmpeg, ffprobe, log = deps["ffmpeg"], deps["ffprobe"], deps["log"]
    rd = dict(seq["redo"])
    sid = safe_id(rd.get("seg_id"))
    idx = next((i for i, s in enumerate(segs) if safe_id(s.get("id")) == sid), -1)
    takes, active = seg_takes(manifest.get(sid) or {})
    src = next((t for t in takes if t["key"] == rd.get("key")), None)
    if idx < 0 or not src or not Path(str(src.get("raw") or "")).is_file():
        raise RuntimeError("要重拍的版本已经不在了，刷新一下再试")
    if src.get("clip"):
        raise RuntimeError("导入的视频不能重拍，只能剪")
    no, seg, raw = idx + 1, segs[idx], Path(src["raw"])
    info = probe(ffprobe, raw)
    total = int(info["frames"])
    strength = max(0.05, min(1.0, float(rd.get("strength") or 1.0)))
    whole = bool(rd.get("whole"))
    head = int(src.get("ctx") or 0) if any(s.get("dir") == "prev" for s in take_srcs(src)) else 0
    a, b = (0, total) if whole else redo_span(rd.get("a") or 0, rd.get("b") or total, total)
    pid = man_p.parent.name
    prog.seg(sid, "running", frames=total, ctx=0)
    work = man_p.parent / "work"
    work.mkdir(parents=True, exist_ok=True)
    tag = fingerprint([src["key"], a, b, strength])[:10]
    mask = work / f"redo_{tag}_mask.mp4"
    g = 255 if strength >= 1 else int(round(strength * 255))
    parts = [("black", a), (f"0x{g:02x}{g:02x}{g:02x}", b - a), ("black", total - b)]
    parts = [p for p in parts if p[1] > 0]
    cmd = [ffmpeg, "-v", "error", "-y"]
    for color, n in parts:
        cmd += ["-f", "lavfi", "-i", f"color={color}:s={info['width']}x{info['height']}:r={FPS}:d={n / FPS + 1:.3f}"]
    flt = ";".join(f"[{i}]trim=end_frame={n}[m{i}]" for i, (_c, n) in enumerate(parts))
    flt += ";" + "".join(f"[m{i}]" for i in range(len(parts))) + f"concat=n={len(parts)}:v=1,setpts=N/{FPS}/TB"
    _run([*cmd, "-filter_complex", flt, "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-frames:v", str(total), str(mask)])
    ref_items, _ = _seg_refs(ffmpeg, seg, no, man_p.parent / "media")
    ov = dict(seg.get("overrides") or {})
    upd: dict[str, Any] = {
        "prompt": str(rd.get("prompt") or seg.get("prompt") or ""), "prompt_neg": str(seg.get("prompt_neg") or base.prompt_neg or ""),
        "seconds": round(total / FPS, 6), "window_mode": "off", "shots": [], "ref_items": [], "ref_image": "", "first_frame": "",
        "last_frame": "", "keep_raw_prompt": True, "seq": None, "video_submode": "standard", "audio_mode": "generate",
        "out_name": f"{SEQ_TMP}/{pid}/seg{no:02d}_{tag[:8]}_{int(time.time()) % 100000:05d}",
    }
    if "refmods" in seg:
        upd["refmods"] = list(seg.get("refmods") or [])
    upd.update({k: ov[k] for k in _OV_KEYS if ov.get(k) not in (None, "") and k != "seed"})
    inj: dict[str, Any] = {"drop": ["--window-frames", "--window-overlap", "--window-rope", "--window-blend", "--audio",
                                    "--first-frame", "--last-frame", "--canvas", "--mask", "--denoise"],
                           "canvas": str(raw), "mask": str(mask)}
    if str(seg.get("type") or "") == "r2v":
        upd["video_submode"], upd["ref_items"] = "multiref", ref_items
    elif ref_items:
        inj["extra_refs"] = ref_items
    csrc = str(raw).replace("\\", "/")
    inj["audio"] = f"{csrc}:0s-{int(round(total / FPS * 1000))}ms" if info["has_audio"] else "none"
    if str(seg.get("upscale") or "inherit") == "off":
        upd["upscaler"] = upd["latent_upscaler"] = "off"
    why = _latent_guard(upd, base, seg, deps)
    if why:
        log(f"[多段] 第 {no} 段：{why}，本段直接用 {upd['size']} 出片")
    if all(str(upd.get(k) or getattr(base, k, "") or "off").lower() in ("off", "none") for k in ("upscaler", "latent_upscaler")):
        upd["aspect"], upd["size"] = "custom", f"{info['width']}x{info['height']}"  # the version's own size, whatever is set now
    what = f"整段精修，强度 {strength:g}" if whole else f"重做第 {a + 1}–{b} 帧，强度 {strength:g}"
    log(f"[多段] ▶ 第 {no} 段 #{src.get('no')}：{what}，声音不变")
    fields = type(base).model_fields
    res = deps["worker"](base.model_copy(update={k: v for k, v in {**upd, "seg_inject": inj}.items() if k in fields}), cfg, doc)
    out = _keep_render(res, man_p.parent)
    if not whole:  # the frames that were not picked stay exactly as they were
        splice_clip(ffmpeg, ffprobe, raw, out, a, b, total)
    prog.seg(sid, "rendered")
    t = {k: v for k, v in src.items() if k not in ("key", "no", "at", "raw", "body", "body_key", "like", "size")}
    t.update(fp=src.get("fp") or src["key"], raw=str(out), reroll=False, seed=getattr(base, "seed", None),
             size=[int(x) for x in (probe(ffprobe, out)["width"], probe(ffprobe, out)["height"])],
             redo={"from": src.get("no"), "a": a, "b": b, "strength": strength, "whole": whole})
    if (whole and strength <= 0.5) or redo_keeps_ends(a, b, total, head):
        t["like"] = src_key(src)
    held = {str(k) for k in (seq.get("keep_keys") or [])} | {src["key"], active}
    _add_take(takes, t, held)
    s0, s1 = t.get("span") or t.get("span0") or [0, total]
    body = out.with_name(out.stem + "_body.mp4")
    trim_clip(ffmpeg, out, body, int(s0), None, end_frame=int(s1))
    t.update(body=str(body), body_key=str(src.get("body_key") or ""))
    manifest[sid] = {"fp": t["fp"], "raw": str(out), "body": str(body), "ctx": t.get("ctx", 0), "frames": t.get("frames", total),
                     "body_key": t["body_key"], "takes": takes, "active": t["key"]}
    man_p.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    results = [{"id": sid, "index": idx, "status": "rendered", "raw": str(out), "body": str(body),
                "raw_url": deps["outputs_url"](out), "body_url": deps["outputs_url"](body)}]
    one = [{**s, "run": i == idx, **({"prompt": upd["prompt"]} if i == idx else {})} for i, s in enumerate(segs)]
    return _emit_segments(req, base, one, results, safe_id(seq.get("project_name") or pid), deps["output_dir"] / "videos", deps, ffprobe, log, pid)


# ---- 工程列表: the UI state of every 多段 project, kept next to its versions
def save_project(root: Path, ui: dict[str, Any]) -> None:
    pid = safe_id(ui.get("projectId"))
    if not isinstance(ui.get("segs"), list) or not ui["segs"]:
        raise ValueError("工程里没有段落")
    d = root / pid
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / f"project.{uuid.uuid4().hex[:8]}.tmp"
    tmp.write_text(json.dumps(ui, ensure_ascii=False), encoding="utf-8")
    tmp.replace(d / "project.json")


def load_project(root: Path, pid: str) -> dict[str, Any]:
    p = root / safe_id(pid) / "project.json"
    try:
        ui = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError("找不到这个工程") from exc
    return ui


def list_projects(root: Path) -> list[dict[str, Any]]:
    """Saved projects, the latest first: {id, name, segments, routes, rendered, at, poster}."""
    out = []
    for p in root.glob("*/project.json") if root.is_dir() else []:
        try:
            ui = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        man: dict[str, Any] = {}
        try:
            man = json.loads((p.parent / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            pass
        segs = [s for s in ui.get("segs") or [] if isinstance(s, dict)]
        first = next((s for s in segs if safe_id(s.get("id")) in man), None)
        e = man.get(safe_id(first.get("id"))) if first else None
        text = next((str(s.get("prompt") or "").strip() for s in segs if str(s.get("prompt") or "").strip()), "")
        out.append({"id": p.parent.name, "name": str(ui.get("name") or ""), "segments": len(segs), "routes": max(1, len(ui.get("routes") or [])),
                    "rendered": sum(1 for x in man.values() if isinstance(x, dict) and seg_takes(x)[0]), "at": int(p.stat().st_mtime), "text": text[:80],
                    "poster": {"seg_id": safe_id(first["id"]), "key": seg_takes(e)[1]} if e else None})
    return sorted(out, key=lambda x: -x["at"])


def delete_project(root: Path, pid: str) -> None:
    """The project and every version in it. The clips and films already in videos/ stay."""
    d = (root / safe_id(pid)).resolve()
    if d.parent != root.resolve() or not (d / "project.json").is_file():
        raise ValueError("找不到这个工程")
    shutil.rmtree(d)


def splice_clip(ffmpeg: str, ffprobe: str, old: Path, new: Path, a: int, b: int, total: int) -> None:
    """In place: `new` keeps only its frames [a, b); the rest is `old`'s own picture, and all of its sound."""
    i = probe(ffprobe, new)
    w, h = i["width"], i["height"]
    tmp = new.with_name(new.stem + "_splice.mp4")
    parts = [("0", 0, a), ("1", a, b), ("0", b, total)]
    parts = [p for p in parts if p[2] > p[1]]
    flt = ";".join(f"[{s}:v]trim=start_frame={x}:end_frame={y},setpts=PTS-STARTPTS,scale={w}:{h}:flags=lanczos,setsar=1[p{k}]"
                   for k, (s, x, y) in enumerate(parts))
    flt += ";" + "".join(f"[p{k}]" for k in range(len(parts))) + f"concat=n={len(parts)}:v=1,setpts=N/{FPS}/TB[v]"
    _run([ffmpeg, "-v", "error", "-y", "-i", str(old), "-i", str(new), "-filter_complex", flt, "-map", "[v]", "-map", "0:a?",
          "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", *_color_tags(ffmpeg, new), "-c:a", "copy", str(tmp)])
    tmp.replace(new)


def anchor_picture(ffmpeg: str, raw: Path, key: str, work: Path) -> Path:
    """首段锚点: one clean picture of the first segment (half a second in), shown to every continued one."""
    out = work / f"anchor_{fingerprint([key, raw.name])[:12]}.png"
    if not out.is_file():
        work.mkdir(parents=True, exist_ok=True)
        _run([ffmpeg, "-v", "error", "-y", "-i", str(raw), "-vf", "select=gte(n\\,12)", "-frames:v", "1", str(out)])
    return out


def _run_sequence(req: Any, cfg: dict[str, Any], doc: dict[str, Any], deps: dict[str, Any], prog: _Progress) -> dict[str, Any]:
    seq: dict[str, Any] = dict(req.seq or {})
    log: Callable[[str], None] = deps["log"]
    worker: Callable[..., dict[str, Any]] = deps["worker"]
    ffmpeg: str = deps["ffmpeg"]
    ffprobe: str = deps["ffprobe"]
    out_root: Path = deps["output_dir"] / "videos"
    to_frames: Callable[[float], int] = deps["seconds_to_frames"]
    pid = safe_id(seq.get("project_id"))
    proj_dir = deps["output_dir"] / SEQ_SUBDIR / pid
    media_dir = proj_dir / "media"
    proj_dir.mkdir(parents=True, exist_ok=True)
    man_p = proj_dir / "manifest.json"
    try:
        manifest = json.loads(man_p.read_text(encoding="utf-8")) if man_p.is_file() else {}
    except (OSError, json.JSONDecodeError):
        manifest = {}
    segs: list[dict[str, Any]] = [s for s in (seq.get("segments") or []) if isinstance(s, dict)]
    if not segs:
        raise RuntimeError("多段：至少需要 1 段")
    keep_tail = bool(seq.get("keep_tail", True))
    cl_raw = seq.get("cont_lora") if isinstance(seq.get("cont_lora"), dict) else {}
    cont_lora = ({"file": str(cl_raw.get("file") or "").strip(), "strength": float(cl_raw.get("strength") if cl_raw.get("strength") is not None else 0.5), "mode": "auto"}
                 if str(cl_raw.get("file") or "").strip() else None)  # extra LoRA for continued segments only
    base = req.model_copy(update={"seq": None, "seg_inject": None, "batch_count": 1})
    base_fp = {k: v for k, v in base.model_dump().items() if k not in ("prompt", "out_name", "seed", "batch_count",
                                                                        "batch_seed_mode", "shots", "ref_items",
                                                                        "first_frame", "last_frame", "refmods")}
    # A project begun before the size table matched ComfyUI goes on at its own size (set after base_fp: old takes stay valid)
    old_size = legacy_video_size(base.aspect, base.mp, project_size(manifest, ffprobe))
    if old_size:
        log(f"[多段] 这个工程沿用原来的尺寸 {old_size}，和已经出的片保持一致")
        base = base.model_copy(update={"aspect": "custom", "size": old_size})

    if isinstance(seq.get("redo"), dict):
        return _run_redo(req, base, seq, segs, manifest, man_p, cfg, doc, deps, prog)
    held = {str(k) for k in (seq.get("keep_keys") or [])}  # versions other storyboard routes show stay, however old
    anchor_on = bool(seq.get("anchor"))

    results: list[dict[str, Any]] = []
    total_n = len(segs)
    # Every seam has one direction. The seam between i and i+1 is ↓ (i+1 continues i: segs[i+1].continue_prev) or
    # ↑ (i is a Before of i+1: segs[i].continue_next) or a hard cut. A segment with both seams pointing at it is a
    # Bridge (opens on i-1's ending, ends on i+1's opening). A segment is made once every segment it hangs on is.
    # The last segment can also end on the first one's opening (闭环), so the film plays round without a jump.
    heads, tails = seam_plan(segs)
    order = seq_order(segs)
    done: dict[int, tuple[Path, str, str, int]] = {}  # index -> (raw, version key, segment id, version number)
    body_of: dict[int, Path] = {}
    cut_of: dict[int, tuple[str, str, int, int]] = {}  # index -> (segment id, version key, first frame, end frame)
    for idx in order:
        seg = segs[idx]
        no = idx + 1
        sid = safe_id(seg.get("id") or f"s{no}")
        stype = str(seg.get("type") or "t2v").lower()
        seconds = max(0.5, float(seg.get("seconds") or 5.0))
        hsrc = done.get(idx - 1) if heads[idx] else None
        tno = (tails[idx] or 0) + 1  # number of the segment this one ends on
        tsrc = done.get(tails[idx]) if tails[idx] is not None else None
        if heads[idx] and hsrc is None:
            raise RuntimeError(f"第 {no} 段要承接上一段，但上一段没有成片（没跑也没有缓存）。请先跑上一段，或关掉本段的「承接上段」。")
        if tails[idx] is not None and tsrc is None:
            raise RuntimeError(f"第 {no} 段要倒接第 {tno} 段，但第 {tno} 段没有成片。请先跑第 {tno} 段，或关掉倒接。")
        ch = snap_ctx(seg.get("ctx") or 22) if hsrc else 0
        ct = snap_ctx(seg.get("ctx_next") or 22) if tsrc else 0
        cont = bool(hsrc or tsrc)
        bwd = bool(tsrc) and not hsrc  # a plain Before (no head)
        bridge = bool(hsrc and tsrc)
        ctx = ch or ct  # the single locked span of a one-sided continuation (kept for old fingerprints)
        # the versions this one continues from: the previous segment's (head) and/or the next one's (tail)
        srcs = ([{"key": hsrc[1], "sid": hsrc[2], "no": hsrc[3], "dir": "prev", **({"out": hsrc[4]} if hsrc[4] is not None else {})}] if hsrc else []) + \
               ([{"key": tsrc[1], "sid": tsrc[2], "no": tsrc[3], "dir": "next"}] if tsrc else [])
        # a version continued from a cut-short previous version names that out point too (unset = old fingerprints)
        _fpk = [x["key"] + (f"@{x['out']}" if x.get("out") is not None else "") for x in srcs]
        prev_fp = _fpk[0] if len(_fpk) == 1 else _fpk
        audio = dict(seg.get("audio") or {})
        amode = str(audio.get("mode") or "generate").lower()
        apath = str(audio.get("path") or "").strip()
        a_start = float(audio.get("start") or 0.0)
        if amode == "lock" and not (apath and Path(apath).is_file()):
            raise RuntimeError(f"第 {no} 段选了锁定音频驱动，但音频文件不存在：{apath or '未选择'}")

        ref_items, ref_fp = _seg_refs(ffmpeg, seg, no, media_dir)
        anchor = done.get(0) if anchor_on and cont and idx > 0 else None

        new_frames = to_frames(seconds)
        # continued: smallest 17k+5 grid size that holds the locked frames + all requested new frames
        total = 17 * -(-(ch + ct + new_frames - 5) // 17) + 5 if cont else new_frames
        ov = dict(seg.get("overrides") or {})
        fp_src = {
            "base": base_fp, "seg": {k: v for k, v in seg.items() if k not in ("run", "force", "reroll", "ui_snap", "name", "refs")},
            "refs": ref_fp, "audio_file": _file_stamp(apath) if apath else "", "prev": prev_fp if cont else "",
            "frames": [ch, ct, total] if bridge else [ctx, total], "ff": [_file_stamp(str(seg.get("first_frame") or "")), _file_stamp(str(seg.get("last_frame") or ""))],
        }
        if cont and cont_lora:  # only then, so earlier takes keep their fingerprint
            fp_src["cont_lora"] = cont_lora
        if anchor:
            fp_src["anchor"] = anchor[1]
        fp = fingerprint(fp_src)
        clip_made = False
        if stype == "clip":  # an imported clip: nothing to render, only its version to have ready
            ct_take, clip_made = ensure_clip_take(ffmpeg, ffprobe, proj_dir, manifest, seg, no,
                                                  _final_size(base, deps["resolve_video_size"]), held)
            manifest[sid]["active"] = ct_take["key"]
            fp, total = ct_take["fp"], int(ct_take["frames"])
        takes, active_key = seg_takes(manifest.get(sid) or {})
        takes = [t for t in takes if Path(str(t.get("raw") or "")).is_file()]
        active_t = next((t for t in takes if t["key"] == active_key), takes[-1] if takes else None)
        reroll = bool(seg.get("reroll"))
        if active_t and active_t.get("fp") != fp and not reroll and not seq.get("export_film"):
            # params changed back to an earlier version's: reuse that version instead of rendering it again
            same = [t for t in takes if t.get("fp") == fp]
            if same:
                active_t = same[-1]
        cached = active_t or {}
        raw_p = Path(cached.get("raw") or "")
        hit = cached.get("fp") == fp and raw_p.is_file() and not reroll
        run_it = bool(seg.get("run", True)) and stype != "clip"
        if not run_it and not raw_p.is_file():  # noqa: E501 (no version at all)
            log(f"[多段] 第 {no}/{total_n} 段未勾选运行，也没有缓存，跳过（不进成片）")
            prog.seg(sid, "skipped")
            results.append({"id": sid, "index": idx, "status": "skipped"})
            continue
        if (hit and not seg.get("force")) or not run_it:
            if stype == "clip":
                log(f"[多段] 第 {no}/{total_n} 段是导入的视频，{'已转成工程的尺寸和帧率' if clip_made else '直接用'}")
            elif not hit:
                log(f"[多段] 第 {no}/{total_n} 段未勾选运行，沿用旧缓存（参数已改，未重跑）")
            else:
                log(f"[多段] 第 {no}/{total_n} 段参数没变，直接用缓存")
            out_raw = raw_p
            status = "cached" if hit else "stale"
            prog.seg(sid, status)
        else:
            # ---- build per-segment request
            prog.seg(sid, "running", frames=total, ctx=ctx)
            upd: dict[str, Any] = {
                "prompt": str(seg.get("prompt") or ""),
                "prompt_neg": str(seg.get("prompt_neg") or base.prompt_neg or ""),
                "seconds": round(total / FPS, 6),
                "window_mode": "off",
                "shots": [],
                "ref_items": [],
                "ref_image": "",
                "first_frame": "",
                "last_frame": "",
                "out_name": f"{SEQ_TMP}/{pid}/seg{no:02d}_{fp[:8]}_{int(time.time()) % 100000:05d}",
                "keep_raw_prompt": True,
                "seq": None,
            }
            if "refmods" in seg:
                upd["refmods"] = list(seg.get("refmods") or [])
            for k in _OV_KEYS:
                if k in ov and ov[k] not in (None, ""):
                    upd[k] = ov[k]
            if cont and cont_lora:
                upd["extra_loras"] = [*(upd.get("extra_loras") if "extra_loras" in upd else (base.extra_loras or [])), cont_lora]
            if reroll and ov.get("seed") in (None, ""):
                upd["seed"] = random.randint(1, 2**31 - 1)  # 再抽一次: same params, new seed
            first = str(seg.get("first_frame") or "").strip()
            last = str(seg.get("last_frame") or "").strip()
            inj: dict[str, Any] = {"drop": ["--window-frames", "--window-overlap", "--window-rope", "--window-blend"]}
            if anchor:  # last, so the numbers of the segment's own references stay
                ref_items = [*ref_items, f"{anchor_picture(ffmpeg, anchor[0], anchor[1], proj_dir / 'work')}:match"]
            if stype == "r2v":
                upd["video_submode"] = "multiref"
                upd["ref_items"] = ref_items
            else:
                if stype in ("i2v", "fl2v") and not hsrc and not tsrc and first:
                    upd["video_submode"] = "fl2va"
                    upd["first_frame"] = first
                if stype == "fl2v" and last and not tsrc:  # a Before / Bridge ends on the next segment, not a picture
                    upd["video_submode"] = "fl2va"
                    upd["last_frame"] = last
                if "video_submode" not in upd:
                    upd["video_submode"] = "standard"
                if ref_items:
                    inj["extra_refs"] = ref_items
            if str(seg.get("upscale") or "inherit") == "off":
                upd["upscaler"] = "off"
                upd["latent_upscaler"] = "off"
            if cont:
                why = _latent_guard(upd, base, seg, deps)
                if why:
                    log(f"[多段] 第 {no} 段承接：{why}，本段直接用 {upd['size']} 出片")
                canvas = proj_dir / "work" / f"canvas_{no:02d}_{fp[:8]}.mp4"
                build_canvas_span(
                    ffmpeg, ffprobe, (hsrc[0], ch) if hsrc else None, (tsrc[0], ct) if tsrc else None, total, canvas,
                    redraw_head=float(seg.get("redraw") or 0.0), redraw_tail=float(seg.get("redraw_next") or 0.0),
                    audio="lock" if amode == "lock" else ("mute" if amode == "mute" else "generate"),
                    drive=apath, drive_start=a_start)
                inj["canvas"] = str(canvas)
                inj["mask"] = str(canvas.with_name(canvas.stem + "_mask.mp4"))
                inj["drop"] += ["--audio", "--first-frame", "--last-frame", "--canvas", "--mask", "--denoise"]
                # name the canvas as the audio source: with a --ref video tela would otherwise lock that video's sound
                csrc = str(canvas).replace("\\", "/")
                if amode == "mute":
                    inj["audio"] = "none"
                elif amode == "lock":
                    inj["audio"] = f"{csrc}:0s-{int(round(total / FPS * 1000))}ms"
                elif bwd:  # lock the next segment's opening sound at the end
                    inj["audio"] = f"{csrc}:{int(round((total - ct) / FPS * 1000))}ms-{int(round(total / FPS * 1000))}ms"
                else:  # tela locks one span: the opening (a Bridge's ending is cut off in the film anyway)
                    inj["audio"] = f"{csrc}:0s-{int(round(ch / FPS * 1000))}ms"
                upd["audio_mode"] = "generate"
            else:
                if amode == "mute":
                    upd["audio_mode"] = "none"
                elif amode == "lock":
                    upd["audio_mode"] = "custom_file"
                    upd["audio_file"] = trim_media(ffmpeg, apath, a_start, a_start + total / FPS, "audio", media_dir)
                    upd["audio_lock_start"] = None
                    upd["audio_lock_end"] = None
                else:
                    upd["audio_mode"] = "generate"
            fields = type(base).model_fields
            seg_req = base.model_copy(update={k: v for k, v in {**upd, "seg_inject": inj}.items() if k in fields})
            tag = "不承接"
            if bridge:
                tag = f"过渡段：开头接第 {no - 1} 段 {ch} 帧，结尾接第 {tno} 段 {ct} 帧"
            elif cont:
                tag = f"倒接第 {tno} 段开头 {ct} 帧" if bwd else f"承接上段 {ch} 帧"
            log(f"[多段] ▶ 第 {no}/{total_n} 段 · {stype} · {seconds:g} 秒 → {total} 帧 · {tag} · 声音={amode}")
            res = worker(seg_req, cfg, doc)
            out_raw = _keep_render(res, proj_dir)
            status = "rendered"
            prog.seg(sid, "rendered")
            # every render is kept as its own version; the new one goes on the main line
            info = probe(ffprobe, out_raw)
            # a first pass kept because the enlarging failed is a version, but not the finished one: the next run renders again
            cached = {"fp": f"{fp}:first" if res.get("note") else fp, "raw": str(out_raw), "size": [int(info["width"]), int(info["height"])],
                      "srcs": srcs, "prev_sid": srcs[0]["sid"] if srcs else "", "prev_no": srcs[0]["no"] if srcs else 0,
                      "seed": upd.get("seed", getattr(base, "seed", None)), "reroll": reroll,
                      "prev_key": srcs[0]["key"] if srcs else "", "ui_snap": seg.get("ui_snap")}
            _add_take(takes, cached, held)
        # ---- body = drop the locked frames at either end (+ optional exact length)
        body_p = out_raw.with_name(out_raw.stem + "_body.mp4")
        need_start = idx in tails
        span0 = body_span(int(cached.get("frames") or total), ch, ct, total if stype == "clip" else int(round(seconds * FPS)), keep_tail,
                          need_start=need_start, need_end=idx + 1 < total_n and heads[idx + 1])
        locks = [bool(ch > 0 or need_start), bool(ct > 0)]  # ends pinned to a neighbour's frames: no in/out point there
        start_f, end_f = trim_span(span0, cached, lock_start=locks[0], lock_end=locks[1])
        body_key = f"{start_f}:{end_f}:{json.dumps(prev_fp) if cont else ''}"
        if status != "rendered" and Path(cached.get("body") or "").is_file() and cached.get("body_key") == body_key:
            body_p = Path(cached["body"])
        else:
            trim_clip(ffmpeg, out_raw, body_p, start_f, None, end_frame=end_f)
        cached.update(body=str(body_p), body_key=body_key, ctx=ctx, frames=cached.get("frames") or total,
                      span0=list(span0), span=[start_f, end_f], locks=locks)
        if status == "rendered":
            cached["frames"] = total
        manifest[sid] = {"fp": cached.get("fp", ""), "raw": str(out_raw), "body": str(body_p), "ctx": ctx,
                         "frames": cached["frames"], "body_key": body_key, "takes": takes, "active": cached["key"]}
        man_p.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
        body_of[idx] = body_p
        cut_of[idx] = (sid, cached["key"], start_f, end_f)
        # the segments continuing from this one name this exact version in their fingerprint, so switching versions
        # re-renders what continues from it
        # an out point: the next segment continues from the frames just before it (the raw clip stays whole)
        cut_out = end_f if cached.get("out_f") is not None and not locks[1] and end_f < span0[1] else None
        src_clip = out_raw
        if cut_out is not None:
            src_clip = proj_dir / "work" / f"cut_{fingerprint(cached['key'])[:10]}_{cut_out}.mp4"
            if not src_clip.is_file():
                src_clip.parent.mkdir(parents=True, exist_ok=True)
                trim_clip(ffmpeg, out_raw, src_clip, 0, None, end_frame=cut_out)
        done[idx] = (src_clip, src_key(cached), sid, int(cached.get("no") or 0), cut_out)
        results.append({"id": sid, "index": idx, "status": status, "raw": str(out_raw), "body": str(body_p),
                        "raw_url": deps["outputs_url"](out_raw), "body_url": deps["outputs_url"](body_p)})

    results.sort(key=lambda r: r["index"])
    film = sorted(body_of)
    rng = seq.get("export_range")  # 导出指定范围: [from, to] segment numbers (1-based), both kept
    if isinstance(rng, (list, tuple)) and len(rng) == 2 and seq.get("export_film"):
        a, b = sorted(max(1, int(x)) for x in rng)
        film = [i for i in film if a - 1 <= i <= b - 1]
        if not film:
            raise RuntimeError(f"多段：第 {a}–{b} 段里没有任何一段有成片")
    bodies = [body_of[i] for i in film]
    # a seam is continuous when the two neighbours are joined either way (↓ or ↑)
    body_conts = [k > 0 and film[k - 1] == i - 1 and (heads[i] or tails[i - 1] == i) for k, i in enumerate(film)]
    if not bodies:
        raise RuntimeError("多段：没有任何一段有成片")
    name = safe_id(seq.get("project_name") or pid)
    if not seq.get("export_film"):
        # a normal run hands back only the segments that ran; the whole film is joined by 工程 ▾ → 导出整片
        return _emit_segments(req, base, segs, results, name, out_root, deps, ffprobe, log, pid)
    want_color, want_bridge = bool(seq.get("seam_color", True)), bool(seq.get("seam_bridge", False))
    work_dir = proj_dir / "work"
    work_dir.mkdir(parents=True, exist_ok=True)
    # what the joined film is made of; the player compares it with the cards to tell whether a preview is current
    sig = [[*cut_of[i], bool(body_conts[k])] for k, i in enumerate(film)]
    key = fingerprint([sig, [_file_stamp(str(b)) for b in bodies], want_color, want_bridge])
    cur = find_film_preview(work_dir, key)
    if cur is not None:
        log("[多段] 这个范围刚做过精确预览，内容没变，直接用它")
    else:
        cur, complete = _join_film(ffmpeg, ffprobe, bodies, body_conts, work_dir, want_color, want_bridge, prog, log,
                                   deps.get("model_roots"))
        if seq.get("export_preview"):
            cur = save_film_preview(work_dir, cur, {"key": key if complete else "", "sig": sig, "color": want_color,
                                                    "bridge": want_bridge, "keep_tail": keep_tail})
    if seq.get("export_preview"):  # 串播 → 精确预览: stays inside the project, never in videos/
        info = probe(ffprobe, cur)
        log(f"[多段] ✅ 精确预览好了：{len(bodies)} 段（{info['frames']} 帧 · {info['frames'] / FPS:.2f} 秒），没有存进作品库")
        return {"kind": "seq_preview", "path": str(cur), "url": deps["outputs_url"](cur), "name": "精确预览", "rel": "",
                "size": f"{info['width']}x{info['height']}", "seconds": round(info["frames"] / FPS, 2),
                "seq": {"project_id": pid}}
    part = f"_第{film[0] + 1}-{film[-1] + 1}段" if isinstance(rng, (list, tuple)) and len(rng) == 2 else f"_{len(bodies)}段"
    final = deps["resolve_out_path"](out_root, str(base.out_name or ""), f"{name}{part}.mp4", ".mp4")
    shutil.copyfile(cur, final)
    info = probe(ffprobe, final)
    log(f"[多段] ✅ 拼接完成：{len(bodies)} 段 → {final.name}（{info['frames']} 帧 · {info['frames'] / FPS:.2f} 秒）")
    rel = final.resolve().relative_to(out_root.resolve()).as_posix()
    import datetime as _dt
    try:
        deps["write_meta"](final, {
            "kind": "video", "created_at": _dt.datetime.now().isoformat(timespec="seconds"),
            "checkpoint": str(base.checkpoint), "lora": str(base.lora), "size": f"{info['width']}x{info['height']}",
            "seconds": round(info["frames"] / FPS, 2), "frames": info["frames"], "seed": base.seed,
            "prompt": " / ".join(str(s.get("prompt") or "") for s in segs), "params": req.model_dump(),
            "seq_segments": results,
        })
        deps["record_last_run"]("video", checkpoint=str(base.checkpoint), lora=str(base.lora),
                                size=f"{info['width']}x{info['height']}", frames=info["frames"],
                                duration=round(info["frames"] / FPS, 2), quant="", shots=len(bodies), name=final.stem)
    except Exception as exc:  # noqa: BLE001 — metadata is best effort
        log(f"[多段] 写入成片信息失败（不影响成片）：{exc}")
    return {
        "kind": "video",
        "path": str(final),
        "url": deps["outputs_url"](final) or f"/outputs/videos/{rel}",
        "name": final.name,
        "rel": rel,
        "output_rel": rel,
        "size": f"{info['width']}x{info['height']}",
        "seconds": round(info["frames"] / FPS, 2),
        "seq": {"project_id": pid, "segments": results},
    }


def _join_film(ffmpeg: str, ffprobe: str, bodies: list[Path], conts: list[bool], work_dir: Path, color: bool, bridge: bool,
               prog: _Progress, log: Callable[[str], None], model_roots: list[Any] | None) -> tuple[Path, bool]:
    """Join the bodies, then level and bridge the continued seams. Returns (file, whether every wanted step was done)."""
    joined = work_dir / "joined.mp4"
    prog.stage("join")
    concat_clips(ffmpeg, ffprobe, bodies, joined)
    lengths = [probe(ffprobe, b)["frames"] for b in bodies]
    cur, complete = joined, True
    if color and any(conts[1:]):
        prog.stage("level")
        lev = work_dir / "joined_level.mp4"
        if level_chains(ffmpeg, ffprobe, cur, lev, lengths, conts, log=log):
            cur = lev
        else:
            complete = False
    seams = [sum(lengths[:i]) for i in range(1, len(lengths)) if conts[i]]
    if bridge and seams:
        prog.stage("bridge")
        br = work_dir / "joined_bridge.mp4"
        if bridge_seams(ffmpeg, cur, br, seams, log=log, model_roots=model_roots):
            cur = br
        else:
            complete = False
    return cur, complete


# ---- 精确预览 (串播): the joined film kept in <project>/work, one per project, reused by the export when nothing changed
PREVIEW_JSON = "film_preview.json"


def read_film_preview(work_dir: Path) -> dict[str, Any] | None:
    try:
        d = json.loads((work_dir / PREVIEW_JSON).read_text(encoding="utf-8"))
        p = work_dir / Path(str(d["file"])).name
    except (OSError, ValueError, KeyError, TypeError):
        return None
    return {**d, "path": p} if p.is_file() else None


def find_film_preview(work_dir: Path, key: str) -> Path | None:
    d = read_film_preview(work_dir)
    return d["path"] if d and key and d.get("key") == key else None


def save_film_preview(work_dir: Path, src: Path, info: dict[str, Any]) -> Path:
    """Keep ``src`` as the project's only preview; the older one and the join's temp files are removed."""
    dst = work_dir / f"film_preview_{time.time_ns() // 1_000_000}.mp4"  # new name each time: the browser may hold the old one
    src.replace(dst)
    (work_dir / PREVIEW_JSON).write_text(json.dumps({**info, "file": dst.name}, ensure_ascii=False), encoding="utf-8")
    for p in [*work_dir.glob("film_preview_*.mp4"), *work_dir.glob("joined*.mp4")]:
        if p != dst:
            try:
                p.unlink()
            except OSError:  # still being played: goes next time
                pass
    return dst


def _emit_segments(req: Any, base: Any, segs: list[dict[str, Any]], results: list[dict[str, Any]], name: str,
                   out_root: Path, deps: dict[str, Any], ffprobe: str, log: Callable[[str], None], pid: str) -> dict[str, Any]:
    """Copy each segment that was ticked to run this time into videos/ as its own clip (continuation lead-in removed)."""
    import datetime as _dt
    ran = [r for r in results if r.get("body") and segs[r["index"]].get("run", True)]
    if not ran:
        raise RuntimeError("这一轮没有勾选「运行」的段。想把已有的段拼成整片，请用「工程 ▾ → 导出整片」。")
    outs: list[dict[str, Any]] = []
    # the custom output name wins: one clip takes it as is, several get "_第N段" appended
    custom = re.sub(r"\.mp4$", "", str(getattr(base, "out_name", "") or "").strip(), flags=re.I)
    for r in ran:
        no = r["index"] + 1
        raw = (custom if len(ran) == 1 else f"{custom}_第{no}段") if custom else ""
        dst = deps["resolve_out_path"](out_root, raw, f"{name}_第{no}段.mp4", ".mp4")
        shutil.copyfile(r["body"], dst)
        info = probe(ffprobe, dst)
        seg = segs[r["index"]]
        try:
            deps["write_meta"](dst, {
                "kind": "video", "created_at": _dt.datetime.now().isoformat(timespec="seconds"),
                "checkpoint": str(base.checkpoint), "lora": str(base.lora), "size": f"{info['width']}x{info['height']}",
                "seconds": round(info["frames"] / FPS, 2), "frames": info["frames"], "seed": base.seed,
                "prompt": str(seg.get("prompt") or ""), "params": req.model_dump(), "seq_segments": results,
                "seq_take": {"project_id": pid, "seg_id": r["id"], "raw": r.get("raw", "")},
            })
        except Exception as exc:  # noqa: BLE001 — metadata is best effort
            log(f"[多段] 写入成片信息失败（不影响成片）：{exc}")
        log(f"[多段] ✅ 第 {no} 段 → {dst.name}（{info['frames']} 帧 · {info['frames'] / FPS:.2f} 秒）")
        outs.append({"path": dst, "info": info})
    last = outs[-1]
    final, info = last["path"], last["info"]
    rel = final.resolve().relative_to(out_root.resolve()).as_posix()
    log(f"[多段] 本轮出了 {len(outs)} 段（单独的片段，没有拼接）。要整片请用「工程 ▾ → 导出整片」。")
    return {
        "kind": "video", "path": str(final), "url": deps["outputs_url"](final) or f"/outputs/videos/{rel}",
        "name": final.name, "rel": rel, "output_rel": rel, "size": f"{info['width']}x{info['height']}",
        "seconds": round(info["frames"] / FPS, 2), "seq": {"project_id": pid, "segments": results},
    }


# ----------------------------------------------------------------------------- project pack (plan D12)
# Same idea and layout as ComfyUI_MiniMaxH3_Director's .mmxpack.zip (ASCII paths, public assets in shared_params/,
# one folder per segment), but holding the Studio 多段 project as is: project.json is the UI state with every media
# path rewritten to its place in the zip. Rendered segments are not packed: the cache fingerprint holds absolute
# paths + mtimes, so they could not be reused on another machine anyway (re-importing on the same machine maps the
# assets back to the same deduplicated uploads, so the cache still hits there).

PACK_FORMAT = "tela-studio-seq-pack"
PACK_VERSION = 1
PACK_SUBDIR = "seq_packs"
_PACK_KIND = {"image": "Picture", "video": "Video", "audio": "Audio"}
_PACK_MAX_BYTES = 16 * 1024 ** 3


def _media_ext(path: str) -> str:
    import re
    ext = Path(path).suffix.lower()
    return ext if re.fullmatch(r"\.[a-z0-9]{1,8}", ext) else ".bin"


def export_pack(ui: dict[str, Any], out_dir: Path) -> dict[str, Any]:
    import copy
    import datetime
    import zipfile
    data = copy.deepcopy(ui)
    files: dict[str, str] = {}      # zip path -> source file
    by_src: dict[str, str] = {}     # resolved source -> zip path (same file used twice is stored once)
    missing: list[str] = []

    def put(item: dict | None, folder: str, stem: str) -> None:
        if not isinstance(item, dict) or not str(item.get("path") or "").strip():
            return
        src = Path(str(item["path"]))
        if not src.is_file():
            missing.append(str(item.get("name") or src.name))
            item["path"], item["url"] = "", ""
            return
        key = str(src.resolve()).lower()
        rel = by_src.get(key)
        if not rel:
            rel = f"{folder}/{stem}{_media_ext(str(src))}"
            files[rel] = str(src)
            by_src[key] = rel
        item["path"], item["url"] = rel, ""

    def put_list(items: list | None, folder: str) -> None:
        count = {"image": 0, "video": 0, "audio": 0}
        for a in items or []:
            kind = a.get("kind") if isinstance(a, dict) else None
            if kind in count:
                count[kind] += 1
                put(a, folder, f"{_PACK_KIND[kind]}{count[kind]}")

    pub = data.get("pub") if isinstance(data.get("pub"), dict) else {}
    put_list(pub.get("assets"), "shared_params")
    texts: dict[str, str] = {}
    if str(pub.get("prompt") or "").strip():
        texts["shared_params/prompt.txt"] = str(pub["prompt"])
    segs = [s for s in (data.get("segs") or []) if isinstance(s, dict)]
    cards = [(f"segments/{i + 1:02d}", s) for i, s in enumerate(segs)]
    for k, r in enumerate(r for r in (data.get("routes") or []) if isinstance(r, dict)):  # the other storyboard routes
        r.pop("active", None)
        r.pop("trims", None)
        cards += [(f"segments/route{k + 1}_{i + 1:02d}", s) for i, s in enumerate(r.get("segs") or []) if isinstance(s, dict)]
    for folder, s in cards:
        put_list(s.get("assets"), folder)
        put(s.get("first"), folder, "first_frame")
        put(s.get("last"), folder, "last_frame")
        put(s.get("clip"), folder, "clip")
        for k in ("out", "lastSig", "aiPrev", "_runSaved"):
            s.pop(k, None)
        if str(s.get("prompt") or "").strip():
            texts[f"{folder}/prompt.txt"] = str(s["prompt"])
    name = safe_id(data.get("name") or data.get("projectId") or "seq")
    meta = {"format": PACK_FORMAT, "formatVersion": PACK_VERSION, "app": "Tela WebUI 多段",
            "created": datetime.datetime.now().isoformat(timespec="seconds"), "name": data.get("name") or "",
            "segments": len(segs), "files": len(files), "missing": missing}
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    zip_p = out_dir / f"{name}_{stamp}.telaseq.zip"
    with zipfile.ZipFile(zip_p, "w") as zf:
        zf.writestr("pack.json", json.dumps(meta, ensure_ascii=False, indent=1), compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("project.json", json.dumps(data, ensure_ascii=False, indent=1), compress_type=zipfile.ZIP_DEFLATED)
        for rel, txt in texts.items():
            zf.writestr(rel, txt, compress_type=zipfile.ZIP_DEFLATED)
        for rel, src in files.items():
            zf.write(src, rel, compress_type=zipfile.ZIP_STORED)   # media is already compressed
    return {"path": str(zip_p), "name": zip_p.name, "bytes": zip_p.stat().st_size, "files": len(files),
            "segments": len(segs), "missing": missing}


def import_pack(zip_path: Path, store: Callable[[str, bytes], dict[str, Any]]) -> dict[str, Any]:
    """Read a pack; every packed media file goes through ``store(filename, bytes)`` (Studio's deduplicating
    upload store) and gets that path/url back. Returns {"ui": project, "files": n, "missing": [...]}."""
    import zipfile
    try:
        zf = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile as exc:
        raise ValueError("不是有效的 zip 工程包") from exc
    with zf:
        names = set()
        total = 0
        for info in zf.infolist():
            n = info.filename
            if n.startswith(("/", "\\")) or ".." in n.replace("\\", "/").split("/") or ":" in n:
                raise ValueError(f"工程包里有不安全的路径：{n}")
            total += info.file_size
            names.add(n)
        if total > _PACK_MAX_BYTES:
            raise ValueError("工程包解开后超过 16 GB，拒绝导入")
        if "pack.json" not in names or "project.json" not in names:
            raise ValueError("这不是 Studio 多段工程包（缺 pack.json / project.json）")
        meta = json.loads(zf.read("pack.json").decode("utf-8"))
        if meta.get("format") != PACK_FORMAT:
            raise ValueError(f"不认识的工程包格式：{meta.get('format')}")
        if int(meta.get("formatVersion") or 0) > PACK_VERSION:
            raise ValueError("工程包版本比这个 Studio 新，请先更新 Studio")
        ui = json.loads(zf.read("project.json").decode("utf-8"))
        stored: dict[str, dict[str, Any]] = {}
        missing: list[str] = []

        def take(item: Any) -> None:
            if not isinstance(item, dict):
                return
            rel = str(item.get("path") or "")
            if not rel.startswith(("shared_params/", "segments/")):
                return
            if rel not in names:
                missing.append(rel)
                item["path"], item["url"] = "", ""
                return
            if rel not in stored:
                orig = str(item.get("name") or Path(rel).name)
                fname = Path(orig).stem + Path(rel).suffix
                stored[rel] = store(fname, zf.read(rel))
            item["path"], item["url"] = stored[rel]["path"], stored[rel]["url"]

        pub = ui.get("pub") if isinstance(ui.get("pub"), dict) else {}
        for a in pub.get("assets") or []:
            take(a)
        routes = [r for r in (ui.get("routes") or []) if isinstance(r, dict)]
        for s in [*(ui.get("segs") or []), *(s for r in routes for s in (r.get("segs") or []))]:
            if not isinstance(s, dict):
                continue
            for a in s.get("assets") or []:
                take(a)
            take(s.get("first"))
            take(s.get("last"))
            take(s.get("clip"))
    return {"ui": ui, "files": len(stored), "missing": missing + list(meta.get("missing") or [])}

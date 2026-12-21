"""Local: 多段 — imported clips, 首尾闭环, 重拍片刻 / 精修, 首段锚点, the project list and 剧本拆段."""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from pydantic import BaseModel

from studio import local_ext, segments
from studio.core.hardware_doctor import find_tool

FF, FP = find_tool("ffmpeg"), find_tool("ffprobe")


class Req(BaseModel):
    seq: dict | None = None
    seg_inject: dict | None = None
    batch_count: int = 1
    checkpoint: str = "m"
    lora: str = ""
    seed: int = 1
    prompt: str = ""
    prompt_neg: str = ""
    out_name: str = ""
    seconds: float = 5
    aspect: str = "custom"
    mp: str = "1"
    size: str = "64x64"
    video_submode: str = "seq"
    audio_mode: str = "generate"
    ref_items: list = []
    extra_loras: list = []
    latent_upscaler: str = "off"
    upscaler: str = "off"


def make(path: Path, color: str, frames: int, size: str = "64x64", rate: int = 24) -> Path:
    subprocess.run([FF, "-v", "error", "-y", "-f", "lavfi", "-i", f"color={color}:s={size}:r={rate}", "-f", "lavfi", "-i", "sine=440:r=32000",
                    "-frames:v", str(frames), "-t", str(frames / rate), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-crf", "10", str(path)], check=True)
    return path


def lumas(path: Path) -> list[int]:
    raw = subprocess.run([FF, "-v", "error", "-i", str(path), "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                         capture_output=True, check=True).stdout
    return list(raw)


@unittest.skipUnless(FF and FP and shutil.which(FF), "needs ffmpeg")
class RunTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.out = Path(self._tmp.name)
        self.proj = self.out / "seq_projects" / "p1"
        self.calls: list = []
        self.color = "white"

    def _worker(self, req, _cfg, _doc) -> dict:
        self.calls.append(req)
        n = int(round(req.seconds * 24))
        p = self.out / "videos" / (req.out_name + ".mp4")
        p.parent.mkdir(parents=True, exist_ok=True)
        make(p, self.color, n, req.size)
        return {"path": str(p)}

    def run_seq(self, segs: list[dict], **seq) -> dict:
        deps = {"log": lambda *_: None, "worker": self._worker, "ffmpeg": FF, "ffprobe": FP, "output_dir": self.out,
                "seconds_to_frames": lambda s: 17 * max(1, round((s * 24 - 5) / 17)) + 5, "resolve_video_size": lambda a, m, s: s,
                "resolve_out_path": lambda root, name, default, ext: root / (name + ext if name else default),
                "outputs_url": str, "write_meta": lambda *_: None, "record_last_run": lambda *a, **k: None, "latent_audio_window": True}
        (self.out / "videos").mkdir(exist_ok=True)
        return segments.run_sequence(Req(seq={"project_id": "p1", "segments": segs, **seq}), {}, {}, deps)

    def man(self) -> dict:
        return json.loads((self.proj / "manifest.json").read_text(encoding="utf-8"))

    A = {"id": "a", "type": "t2v", "seconds": 3, "prompt": "a"}
    B = {"id": "b", "type": "t2v", "seconds": 3, "prompt": "b", "continue_prev": True, "ctx": 22}

    def test_clip_is_brought_to_24_fps_and_the_projects_size_and_can_be_continued(self) -> None:
        src = make(self.out / "own.mp4", "gray", 90, "160x90", 30)
        t = segments.import_clip(FF, FP, self.proj, {"id": "k", "clip": {"path": str(src), "start": 1, "end": 3}}, 1, "64x64")
        self.assertEqual((t["frames"], t["size"]), (48, [64, 64]))
        self.run_seq([{"id": "k", "type": "clip", "run": False, "clip": {"path": str(src), "start": 1, "end": 3}}, self.B])
        self.assertEqual(len(self.calls), 1)                       # only the segment after it is rendered
        man = self.man()
        self.assertEqual(len(man["k"]["takes"]), 1)                # the import is reused, not made again
        self.assertEqual(man["b"]["takes"][0]["srcs"][0]["key"], t["key"])

    def test_clip_is_made_during_a_run_when_missing_and_never_hangs_on_a_neighbour(self) -> None:
        src = make(self.out / "own.mp4", "gray", 48)
        self.run_seq([self.A, {"id": "k", "type": "clip", "run": False, "continue_prev": True, "ctx": 22, "clip": {"path": str(src)}}])
        k = self.man()["k"]["takes"][0]
        self.assertEqual((k["span"], k["srcs"], k["clip"]), ([0, 48], [], True))
        with self.assertRaisesRegex(RuntimeError, "文件不存在"):
            self.run_seq([self.A, {"id": "z", "type": "clip", "clip": {"path": "nowhere.mp4"}}])

    def test_closing_segment_ends_on_the_first_ones_opening(self) -> None:
        self.run_seq([self.A, {**self.B, "continue_loop": True, "ctx_next": 22}])
        b = self.man()["b"]["takes"][0]
        self.assertEqual([(s["dir"], s["sid"]) for s in b["srcs"]], [("prev", "a"), ("next", "a")])
        self.assertEqual(b["span"], [22, b["frames"] - 22])        # both locked ends stay out of the film
        self.assertEqual(self.man()["a"]["takes"][0]["locks"], [True, False])

    def test_a_circle_with_no_start_is_refused(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "绕成了一圈"):
            segments.seq_order([{"continue_next": True}, {"continue_next": True}, {"continue_loop": True}])

    def test_old_project_keeps_its_size_and_its_finished_segments(self) -> None:
        self.run_seq([self.A], )
        self.assertEqual(self.calls[0].size, "64x64")
        man = self.man()
        man["a"]["takes"][0]["size"] = [640, 1120]
        (self.proj / "manifest.json").write_text(json.dumps(man), encoding="utf-8")
        self.calls.clear()
        with patch.object(segments, "legacy_video_size", lambda a, m, r: "96x64" if r == (640, 1120) else ""):
            self.run_seq([self.A, self.B])
        self.assertEqual([(c.prompt, c.aspect, c.size) for c in self.calls], [("b", "custom", "96x64")])

    def _made(self) -> dict:
        self.color = "black"
        self.run_seq([{**self.A, "seconds": 7}, self.B])
        self.color = "white"
        self.calls.clear()
        return self.man()["a"]["takes"][0]

    def test_redo_changes_only_the_picked_frames_and_keeps_what_follows_valid(self) -> None:
        t = self._made()
        segs = [{**self.A, "seconds": 7}, self.B]
        self.run_seq(segs, redo={"seg_id": "a", "key": t["key"], "a": 60, "b": 80, "strength": 1, "prompt": "jump"})
        man = self.man()
        new = man["a"]["takes"][-1]
        self.assertEqual((man["a"]["active"], new["like"], new["no"], new["fp"]), (new["key"], t["key"], 2, t["fp"]))
        y = lumas(Path(new["raw"]))
        self.assertEqual(len(y), t["frames"])
        lit = [i for i, v in enumerate(y) if v > 128]
        self.assertEqual((lit[0], lit[-1] + 1), (56, 90))          # widened to the model's 17-frame steps
        self.assertEqual(self.calls[0].prompt, "jump")
        self.assertTrue(self.calls[0].seg_inject["audio"].endswith("ms"))
        self.calls.clear()
        self.run_seq(segs)                                         # nothing changed for the next segment
        self.assertEqual(self.calls, [])
        # deleting the original leaves its stand-in, so the next segment still has its source
        res = segments.delete_take(self.proj, self.out / "videos", "a", t["key"], True)
        self.assertEqual([d["seg_id"] for d in res["deleted"]], ["a"])

    def test_redo_at_the_end_is_a_version_of_its_own(self) -> None:
        t = self._made()
        segs = [{**self.A, "seconds": 7}, self.B]
        self.run_seq(segs, redo={"seg_id": "a", "key": t["key"], "a": t["frames"] - 30, "b": t["frames"], "strength": 1})
        self.assertNotIn("like", self.man()["a"]["takes"][-1])
        self.calls.clear()
        self.run_seq(segs)
        self.assertEqual([c.prompt for c in self.calls], ["b"])    # what continues from the changed ending runs again

    def test_light_polish_covers_the_whole_clip_and_keeps_what_follows(self) -> None:
        t = self._made()
        self.run_seq([{**self.A, "seconds": 7}, self.B], redo={"seg_id": "a", "key": t["key"], "whole": True, "strength": 0.3})
        new = self.man()["a"]["takes"][-1]
        self.assertEqual((new["like"], min(lumas(Path(new["raw"]))) > 128), (t["key"], True))
        self.assertTrue(all(70 <= v <= 84 for v in lumas(Path(self.calls[0].seg_inject["mask"]))))

    def test_anchor_goes_last_to_continued_segments_only_and_off_changes_nothing(self) -> None:
        segs = [self.A, {**self.B, "refs": []}]
        self.run_seq(segs)
        self.calls.clear()
        self.run_seq(segs, anchor=False)
        self.assertEqual(self.calls, [])
        self.run_seq(segs, anchor=True)
        self.assertEqual([c.prompt for c in self.calls], ["b"])
        self.assertIn("anchor_", self.calls[0].seg_inject["extra_refs"][-1])


class SizeTableTests(unittest.TestCase):
    def test_sizes_follow_comfyui_and_both_tables_agree(self) -> None:
        import math
        import re
        from studio.compilers.media_grid import VIDEO_SIZE_MAP
        js = (Path(__file__).parents[1] / "studio/static/js/core/store-schema.js").read_text(encoding="utf-8")
        js = js[js.index("VIDEO_SIZES = {"):]
        js = js[:js.index("};")]
        for mp, row in VIDEO_SIZE_MAP.items():
            line = next(x for x in js.splitlines() if x.strip().startswith(f"'{mp}':"))
            self.assertEqual(dict(re.findall(r"'([\d:]+)':'(\d+x\d+)'", line)), row)
            for asp, size in row.items():
                w, h = map(int, asp.split(":"))
                s = math.sqrt(float(mp) * 1024 * 1024 / (w * h))
                self.assertEqual(size, f"{round(w * s / 32) * 32}x{round(h * s / 32) * 32}", (mp, asp))

    def test_only_projects_rendered_at_the_old_size_keep_it(self) -> None:
        from studio.compilers.media_grid import legacy_video_size as old
        self.assertEqual(old("9:16", "0.7", (640, 1120)), "640x1120")
        self.assertEqual(old("9:16", "0.7", (1280, 2240)), "640x1120")  # upscaled x2
        for args in (("9:16", "0.7", (640, 1152)), ("9:16", "0.7", None), ("16:9", "0.57", (1024, 576)), ("custom", "0.7", (640, 1120)), ("9:16", "0.5", (640, 1120))):
            self.assertEqual(old(*args), "", args)


class SeamPlanTests(unittest.TestCase):
    def test_ends_a_segment_hangs_on(self) -> None:
        self.assertEqual(segments.seam_plan([{}, {"continue_prev": True, "continue_loop": True}]), ([False, True], [None, 0]))
        self.assertEqual(segments.seam_plan([{"continue_loop": True}]), ([False], [None]))            # one segment cannot close itself
        self.assertEqual(segments.seam_plan([{"continue_next": True}, {"type": "clip"}]), ([False, False], [1, None]))

    def test_redo_span_and_the_ends_it_keeps(self) -> None:
        self.assertEqual(segments.redo_span(60, 80, 175), (56, 90))
        self.assertEqual(segments.redo_span(0, 3, 175), (0, 5))
        self.assertEqual(segments.redo_span(170, 400, 175), (158, 175))
        self.assertTrue(segments.redo_keeps_ends(22, 153, 175, 0))
        self.assertFalse(segments.redo_keeps_ends(5, 90, 175, 0))
        self.assertTrue(segments.redo_keeps_ends(5, 90, 175, 22))  # its head belongs to the previous segment
        self.assertFalse(segments.redo_keeps_ends(56, 158, 175, 0))


class ProjectListTests(unittest.TestCase):
    def test_save_list_open_delete(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "seq_projects"
            segments.save_project(root, {"projectId": "p1", "name": "one", "segs": [{"id": "a", "prompt": "hello"}]})
            (root / "p1" / "manifest.json").write_text(json.dumps({"a": {"takes": [{"key": "k", "raw": "x"}], "active": "k"}}), encoding="utf-8")
            (root / "old").mkdir()                                  # versions only, never saved as a project
            got = segments.list_projects(root)
            self.assertEqual([(p["id"], p["name"], p["rendered"], p["poster"]) for p in got], [("p1", "one", 1, {"seg_id": "a", "key": "k"})])
            self.assertEqual(segments.load_project(root, "p1")["name"], "one")
            for bad in ("old", "..", "nope"):
                with self.assertRaises(ValueError):
                    segments.delete_project(root, bad)
            segments.delete_project(root, "p1")
            self.assertEqual([p.name for p in root.iterdir()], ["old"])


class ScriptSplitTests(unittest.TestCase):
    def _split(self, text: str) -> dict:
        resp = types.SimpleNamespace(ok=True, status_code=200, text=text, json=lambda: {"choices": [{"message": {"content": text}}]})
        cfg = {"llm_api_base": "http://x/v1", "llm_model": "m", "llm_api_key": "k"}
        attrs = {"load_config": lambda: cfg, "_post_chat_completion": lambda *a, **k: resp}
        with patch.object(local_ext, "app_attr", lambda name, default=None: attrs.get(name, default)):
            return local_ext.seq_split_script("story", 2)

    def test_answer_becomes_cards_with_safe_values(self) -> None:
        got = self._split('<think>{"shots": 1}</think>```json\n' + json.dumps({"look": "film", "shots": [
            {"title": "t1", "seconds": "4", "join": "continue", "prompt": "p1"}, {"seconds": 99, "join": "continue", "prompt": "p2"}, {"prompt": " "}]}) + "\n```")
        self.assertEqual([(s["seconds"], s["join"], s["prompt"]) for s in got["shots"]], [(4.0, "cut", "p1"), (15.0, "continue", "p2")])
        self.assertEqual(got["look"], "film")

    def test_answer_without_shots_is_an_error(self) -> None:
        from fastapi import HTTPException
        with self.assertRaises(HTTPException):
            self._split("sorry")


if __name__ == "__main__":
    unittest.main()

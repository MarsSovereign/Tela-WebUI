# -*- coding: utf-8 -*-
"""Local: what was already made stays when a later step fails, and the queue / shutdown / gallery around it."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import studio.services.generation_runner as runner
import studio.services.media_gallery as gallery
from studio import task_queue as tq
from studio.compilers import infer_lora_role
from studio.core.context import app_attr
from studio.core.hardware_doctor import find_tool
from studio.services.auto_shutdown import AutoShutdownController

FFMPEG = find_tool("ffmpeg")


class FakeTasks:
    cancel_flag = False

    def __init__(self, second):
        self.second, self.logs = second, []

    def log(self, msg):
        self.logs.append(msg)

    def last_tela_error(self):
        return "out of memory"

    def run_cmd(self, cmd, **_):
        if cmd[0] == "one":
            Path(cmd[1]).write_bytes(b"first pass")
            Path(cmd[1]).with_suffix(".json").write_text("spec")
            return 0
        return self.second(self, Path(cmd[1]))


class KeepFirstPass(unittest.TestCase):
    def run_two(self, second, staged=False):
        d = Path(tempfile.mkdtemp())
        self.tasks = FakeTasks(second)
        first, out = d / "x_stage2_tmp.mp4", d / "x.mp4"
        tela_out = d / "staged.mp4" if staged else out
        plan = {"cmd": ["one", str(first)], "post_upscale_cmd": ["two", str(tela_out)], "stage2_tmp_path": str(first),
                "effective": {"upscaler": "relayvsr", "upscaler_family": "relayvsr"}}
        table = {"TASKS": self.tasks, "_tela_runtime_env": lambda c: {}}
        with patch.object(runner, "app_attr", lambda n, *a: table.get(n, app_attr(n, *a))):
            rc = runner._execute_planned_tela_cmds(plan, {}, tela_out, out, staged)
        return rc, plan, out, first

    def test_first_pass_stays(self):
        for name, second in (("fails", lambda t, o: 1), ("writes nothing", lambda t, o: 0),
                             ("empty file", lambda t, o: o.write_bytes(b"") and 0 or 0)):
            for staged in (False, True):
                with self.subTest(name, staged=staged):
                    rc, plan, out, first = self.run_two(second, staged)
                    self.assertEqual((rc, out.read_bytes(), first.exists()), (0, b"first pass", False))
                    self.assertEqual(out.with_suffix(".json").read_text(), "spec")
                    self.assertIn("已保留第一遍", plan["kept_first"])
                    self.assertEqual(plan["effective"]["upscaler"], "")

    def test_good_second_pass_and_cancel(self):
        rc, plan, out, first = self.run_two(lambda t, o: o.write_bytes(b"large") and 0)
        self.assertEqual((rc, out.read_bytes(), first.exists(), plan.get("kept_first")), (0, b"large", False, None))

        def stop(t, o):
            t.cancel_flag = True
            return 1
        rc, plan, out, first = self.run_two(stop)
        self.assertEqual((rc, out.exists(), first.exists()), (1, False, False))


class Queue(unittest.TestCase):
    def test_history_that_cannot_be_written_does_not_stop_the_queue(self):
        d = Path(tempfile.mkdtemp())
        store = tq.TaskHistoryStore(d / "h.json")
        q = tq.BatchQueueController(store, lambda it: {"status": "done", "result": {}})
        real, n = store._save_locked, []

        def once_locked():
            n.append(1)
            if len(n) == 1:
                raise PermissionError("locked")
            real()
        store._save_locked = once_locked
        with patch("builtins.print"):
            q.enqueue_render("video", "a", None)
            q.enqueue_render("video", "b", None)
            for _ in range(100):
                if store.count() == 2 and q.active is None:
                    break
                time.sleep(.02)
        self.assertEqual(store.count(), 2)
        self.assertIsNone(q.active)
        self.assertEqual(len(tq.TaskHistoryStore(d / "h.json").list_items()), 2)

    def test_names_with_special_characters(self):
        d = Path(tempfile.mkdtemp())
        self.assertEqual(tq.outputs_url(d / "videos" / "夜 #1 50%?.mp4".replace("?", ""), d), "/outputs/videos/夜 %231 50%25.mp4")

    def test_each_item_of_a_batch_keeps_its_own_seed(self):
        made = []
        req = runner.UpscaleReq(input_path="x.mp4", seed=100, batch_count=3, batch_seed_mode="increment")

        class Ctrl:
            def enqueue_render_batch(self, specs, **_):
                made.extend(specs)
                return [{} for _ in specs]

            def __getattr__(self, _):
                return lambda *a, **k: {}
        table = {"QUEUE_CTRL": Ctrl(), "AUTO_SHUTDOWN": None}
        for seed, mode, want in ((100, "increment", [100, 101, 102]), (-1, "increment", [-1] * 3), (100, "random", [-1] * 3), (7, "same", [7] * 3)):
            made.clear()
            r = req.model_copy(update={"seed": seed, "batch_seed_mode": mode})
            with patch.object(runner, "app_attr", lambda n, *a: table.get(n, app_attr(n, *a))):
                try:
                    runner._enqueue_render_batch("upscale", r, {}, {}, source="test")
                except Exception:  # noqa: BLE001 - only what is handed to the queue matters here
                    if not made:
                        raise
            self.assertEqual([m["params"]["seed"] for m in made], want, mode)


class Shutdown(unittest.TestCase):
    def ctrl(self, answer):
        c = AutoShutdownController(enabled=True, on_change=None, on_log=None, exec_shutdown=lambda s: (True, ""), exec_cancel=lambda: answer[0])
        c.on_task_finished({"status": "done"}, {"active": None, "pending_count": 0})
        return c

    def test_a_refused_cancel_stays_in_view(self):
        for how in (lambda c: c.arm(enabled=False), lambda c: c.cancel(), lambda c: c.arm(delay_sec=600)):
            answer = [(False, "access denied")]
            c = self.ctrl(answer)
            snap = how(c)
            self.assertTrue(snap["countdown_active"])
            self.assertEqual(snap["command_error"], "cancel:access denied")
            answer[0] = (True, "")
            snap = c.cancel()
            self.assertEqual((snap["countdown_active"], snap["command_error"]), (False, ""))


class Gallery(unittest.TestCase):
    def test_every_work_is_listed_and_pictures_are_no_videos(self):
        d = Path(tempfile.mkdtemp())
        (d / "videos").mkdir()
        for i in range(520):
            (d / "videos" / f"v{i} #1.mp4").write_bytes(b"x")
        (d / "videos" / "sheet.png").write_bytes(b"x")
        table = {"OUTPUT_DIR": d}
        with patch.object(gallery, "app_attr", lambda n, *a: table.get(n, app_attr(n, *a))), \
                patch.object(gallery, "_load_gallery_stars", lambda: {}), patch.object(gallery, "_history_elapsed_lookup", lambda: {}):
            r = gallery.list_gallery_items()
            self.assertEqual(r["total"], 520)
            self.assertTrue(all("%231.mp4" in x["url"] and "#1" in x["rel"] for x in r["items"]))
            self.assertEqual(len(gallery.list_gallery_items(limit=10)["items"]), 10)
            src = r["items"][0]["url"]
            self.assertTrue(gallery._resolve_thumb_source(src).is_file())


@unittest.skipUnless(FFMPEG, "ffmpeg")
class CompareExport(unittest.TestCase):
    def test_short_sound_does_not_cut_the_picture(self):
        from studio.compilers.media_grid import probe_media_file
        from studio.routes import local_routes as lr
        d = Path(tempfile.mkdtemp())
        (d / "videos").mkdir()
        run = lambda *a: subprocess.run([FFMPEG, "-y", "-v", "error", *a], check=True)  # noqa: E731
        run("-f", "lavfi", "-i", "testsrc=s=64x64:d=3:r=24", str(d / "videos/a.mp4"))
        for sound in (1, 6):
            run("-f", "lavfi", "-i", "testsrc=s=64x64:d=3:r=24", "-f", "lavfi", "-i", f"sine=d={sound}", str(d / "videos/b.mp4"))
            for x, y in ("ab", "ba"):
                with patch.object(lr, "_out_dir", lambda: d):
                    r = lr.api_compare_export(lr.CompareExportReq(before_url=f"/outputs/videos/{x}.mp4", after_url=f"/outputs/videos/{y}.mp4"))
                m = probe_media_file(d / "compare" / r["name"])
                self.assertAlmostEqual(float(m["duration"]), 3, delta=.1)


class LoraRole(unittest.TestCase):
    def test_a_style_lora_named_after_a_route_gets_no_warning(self):
        import inspect
        from studio.compilers import solver_guards as g
        self.assertEqual(infer_lora_role("anime_fl2v_style.safetensors"), "fl2va")
        fn = next(v for k, v in vars(g).items() if inspect.isfunction(v) and "lora_ckpt_role_mismatch" in inspect.getsource(v))
        self.assertIn('lora_fam != "style"', inspect.getsource(fn))


if __name__ == "__main__":
    unittest.main()

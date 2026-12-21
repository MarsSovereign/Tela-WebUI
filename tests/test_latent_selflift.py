"""Local: latent two-stage upscale, ComfyUI SelfLift style — canvas = output, stage 1 = canvas × ratio."""
import tempfile
import unittest
from pathlib import Path

from studio import app as studio_app
from studio import local_ext
from tests.test_v0520_adaptation import _cfg, _doc, _write_base_models, _write_latent_upscaler_stub


class LatentSelfLiftSizingTests(unittest.TestCase):
    def test_split_sizes(self):
        class R:
            latent_upscaler = "auto"
            latent_upscaler_ratio = 0.5
            latent_upscaler_size = ""
        self.assertEqual(local_ext.latent_split_sizes(R, "1312x736"), ("672x384", "1312x736"))
        R.latent_upscaler = "off"
        self.assertEqual(local_ext.latent_split_sizes(R, "1312x736"), ("1312x736", ""))
        R.latent_upscaler, R.latent_upscaler_size = "auto", "1920x1088"  # explicit size keeps the old meaning
        self.assertEqual(local_ext.latent_split_sizes(R, "1312x736"), ("1312x736", ""))

    def _plan(self, kind, **kw):
        with tempfile.TemporaryDirectory() as tmp:
            mdir = Path(tmp) / "models"
            _write_base_models(mdir)
            _write_latent_upscaler_stub(mdir / "latent_upscale_models" / "minimax_h3_latent_upscaler_3d_conv_v1_bf16.safetensors")
            cfg, doc = _cfg(mdir), _doc("0.5.20")
            if kind == "video":
                req = studio_app.VideoGenReq(prompt="Snowy courtyard", aspect="16:9", mp="0.98", lora="none", **kw)
                return studio_app.compile_video_plan(req, cfg, doc, is_preview=True)
            req = studio_app.SwapGenReq(swap_engine="ref2va", guide_video="<guide_video>", role_image="<role>",
                                        aspect="16:9", mp="0.98", lora="none", **kw)
            return studio_app.compile_swap_plan(req, cfg, doc, is_preview=True)

    def test_multi_segment_is_checked_by_its_longest_segment(self):
        seg = {"type": "t2v", "prompt": "Snow falls", "run": True}

        def plan(*segs):
            return self._plan("video", video_submode="seq", seconds=sum(s["seconds"] for s in segs), seq={"project_id": "p", "segments": list(segs)})

        ids = lambda p: {c["id"] for c in p["conflicts"]}
        ok = plan({**seg, "seconds": 15}, {**seg, "seconds": 10, "continue_prev": True, "ctx": 22}, {**seg, "seconds": 10, "continue_prev": True})
        self.assertFalse(ids(ok) & {"long_video_requires_prompt_beats", "window_per_beat_too_long", "seq_segment_too_long", "tela_auto_window_risk"}, ok["conflicts"])
        self.assertNotIn("||", ok["vram_plan"]["summary"])
        self.assertLessEqual(ok["effective"]["frames"], 362)
        # 21.5 s of new frames + the frames held from the segment before is over the limit
        long = plan({**seg, "seconds": 5}, {**seg, "seconds": 21.5, "continue_prev": True, "ctx": 22})
        self.assertIn("第 2 段", next(c["message"] for c in long["conflicts"] if c["id"] == "seq_segment_too_long"))
        done = plan({**seg, "seconds": 5}, {**seg, "seconds": 30, "run": False})
        self.assertNotIn("seq_segment_too_long", ids(done))

    def test_video_split_canvas_is_output(self):
        plan = self._plan("video", latent_upscaler="auto", latent_upscaler_mode="split", steps=10,
                          latent_upscaler_s2=3, latent_upscaler_ratio=0.5)
        cmd = plan["cmd"]
        canvas = studio_app.resolve_video_size("16:9", "0.98", "")
        small, out = local_ext.latent_split_sizes(
            type("R", (), {"latent_upscaler": "auto", "latent_upscaler_ratio": 0.5, "latent_upscaler_size": ""}), canvas)
        self.assertEqual(out, canvas)
        self.assertEqual(cmd[cmd.index("--size") + 1], small)
        spec = cmd[cmd.index("--latent-upscaler") + 1]
        self.assertIn(":7+3", spec)
        self.assertIn(f":size={canvas}", spec)
        self.assertEqual(plan["effective"]["stage2_size"], canvas)

    def test_refine_also_uses_canvas_as_output(self):
        plan = self._plan("video", latent_upscaler="auto", latent_upscaler_mode="refine", latent_upscaler_ratio=0.75)
        canvas = studio_app.resolve_video_size("16:9", "0.98", "")
        spec = plan["cmd"][plan["cmd"].index("--latent-upscaler") + 1]
        self.assertIn(f":size={canvas}", spec)
        self.assertNotEqual(plan["cmd"][plan["cmd"].index("--size") + 1], canvas)


if __name__ == "__main__":
    unittest.main()

"""Local: tela 0.5.26 latent second-pass adaptation (#427 refine overrides, #460 audio window)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from studio.compilers.specs_features import _build_latent_upscaler_cli_spec  # noqa: E402

NEW = {"latent_upscaler": True, "shots_upscaler_fixed": True, "latent_refine_mods": True, "latent_audio_window": True}
OLD = {"latent_upscaler": True, "shots_upscaler_fixed": True}
SCAN = {"available_latent_upscalers": [{"filename": "minimax_h3_latent_upscaler_3d_conv_v1_bf16.safetensors", "variant": "3d_conv_v1"}]}


def build(caps, **kw):
    conflicts = []
    args = dict(latent_upscaler="3d_conv_v1", mode="refine", s1=0, s2=0, split_sigma=None, denoise=0.4,
                scale=2.0, size="", scan=SCAN, doc={}, conflicts=conflicts, eff_steps=8, tela_caps=caps)
    args.update(kw)
    spec, meta = _build_latent_upscaler_cli_spec(**args)
    return spec, meta, [c["id"] for c in conflicts]


class Tela0526LatentTests(unittest.TestCase):
    def test_same_size_refine(self):
        spec, meta, cids = build(NEW, latent_upscaler="same_size", mode="split", size="1088x1920")
        self.assertEqual(spec, "none:denoise=0.4")
        self.assertEqual(meta["mode"], "refine")
        self.assertEqual(cids, [])

    def test_refine_steps_and_sampler(self):
        spec, meta, cids = build(NEW, refine_steps=6, stage2_sampler="euler")
        self.assertEqual(spec, "minimax_h3_latent_upscaler_3d_conv_v1_bf16.safetensors:denoise=0.4:steps=6:sampler=euler")
        self.assertEqual(meta["refine_stage2_steps"], 6)
        self.assertEqual(cids, [])

    def test_split_takes_sampler(self):
        spec, _, _ = build(NEW, mode="split", s2=2, stage2_sampler="lcm")
        self.assertIn(":6+2:sampler=lcm", spec)

    def test_upscale_only_drops_sampler(self):
        spec, _, _ = build(NEW, mode="upscale_only", stage2_sampler="lcm")
        self.assertNotIn("sampler=", spec)

    def test_old_tela_flags_new_options(self):
        _, _, cids = build(OLD, refine_steps=6)
        self.assertIn("latent_refine_mods_requires_0526", cids)

    def test_audio_window_allowed_on_0526_only(self):
        _, _, new_cids = build(NEW, audio_arg="C:/a/canvas.mp4:0s-1.5s")
        _, _, old_cids = build(OLD, audio_arg="C:/a/canvas.mp4:0s-1.5s")
        self.assertNotIn("latent_upscaler_audio_slice_mutex", new_cids)
        self.assertIn("latent_upscaler_audio_slice_mutex", old_cids)


if __name__ == "__main__":
    unittest.main()

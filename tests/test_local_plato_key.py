"""Plato Keys: small Qwen3-VL encoder + key reach tela's command, and a wrong pair is explained up front."""
from __future__ import annotations

import json
import struct
import tempfile
import types
import unittest
from pathlib import Path

from studio import local_ext as lx
from studio.compilers import solver_guards


def _st(path: Path, shapes: dict[str, list[int]]) -> Path:
    head = json.dumps({k: {"dtype": "BF16", "shape": v, "data_offsets": [0, 0]} for k, v in shapes.items()}).encode()
    path.write_bytes(struct.pack("<Q", len(head)) + head)
    return path


class PlatoKeyTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.enc2 = _st(root / "qwen3vl_2b.safetensors", {"model.embed_tokens.weight": [10, 2048]})
        self.enc4 = _st(root / "qwen3vl_4b.safetensors", {"model.embed_tokens.weight": [10, 2560]})
        self.enc32 = _st(root / "qwen3vl_32b.safetensors", {"model.embed_tokens.weight": [10, 5120]})
        self.key2 = _st(root / "k2.safetensors", {"weight": [5120, 2048], "mu_x": [2048], "mu_y": [5120]})
        self.bad = _st(root / "bad.safetensors", {"x": [1]})

    def _problem(self, te, key) -> str:
        return lx._local_plato_problem(types.SimpleNamespace(text_encoder=str(te), plato_key=str(key)), {})

    def test_matching_pair_and_plain_setup_are_fine(self) -> None:
        self.assertEqual(self._problem(self.enc2, self.key2), "")
        self.assertEqual(self._problem("", ""), "")
        self.assertEqual(self._problem(self.enc32, ""), "")

    def test_wrong_pairs_say_what_is_wrong(self) -> None:
        self.assertIn("现在没选 Key", self._problem(self.enc2, ""))
        self.assertIn("2B 一起用，现在的文本编码器对不上：4B", self._problem(self.enc4, self.key2))
        self.assertIn("Qwen3-VL 2B 一起用", self._problem("", self.key2))
        self.assertIn("用不了", self._problem(self.enc2, self.bad))
        self.assertIn("不在了", self._problem(self.enc2, self.key2.with_name("gone.safetensors")))

    def test_unsupported_encoder_is_named_even_without_a_key(self) -> None:
        q35 = _st(self.enc2.with_name("qwen35.safetensors"), {"model.embed_tokens.weight": [10, 4096], "a.linear_attn.b": [1]})
        self.assertIn("Qwen3.5", self._problem(q35, ""))

    def test_flag(self) -> None:
        req = types.SimpleNamespace(plato_key=str(self.key2))
        self.assertEqual(lx._local_extra_flags(req, {}, [], ""), ["--plato-key", str(self.key2)])

    def test_small_encoder_is_not_reported_as_a_missing_model(self) -> None:
        self.assertTrue(lx._local_is_small_encoder(str(self.enc2)))
        self.assertFalse(lx._local_is_small_encoder(str(self.enc32)))
        self.assertFalse(lx._local_is_small_encoder("qwen3vl_2b.safetensors"))
        fn = next(f for n, f in vars(solver_guards).items() if callable(f) and "指定文本编码器 " in getattr(f, "__code__", types.SimpleNamespace(co_consts=())).co_consts)
        for te, missing in ((self.enc2, False), (self.enc2.with_name("none.safetensors"), True)):
            conflicts: list = []
            req = types.SimpleNamespace(text_encoder=str(te), checkpoint="auto", lora2="", extra_loras=None)
            fn(conflicts, {}, req, "", "fl2va", "")
            self.assertEqual("指定文本编码器" in json.dumps(conflicts, ensure_ascii=False), missing)


if __name__ == "__main__":
    unittest.main()

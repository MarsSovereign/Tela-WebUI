"""Local: long render specs go to a `--metadata sidecar` file on Windows (WinError 206 guard)."""
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from studio import local_ext as lx
from studio.services import generation_runner as gr


class MetaSidecarTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _cmd(self, prompt: str):
        pf = self.tmp / "p.txt"
        pf.write_text(prompt, encoding="utf-8")
        return ["tela.exe", "render", "--seed", "1", "--prompt", "@" + str(pf)]

    def test_short_prompt_stays_embedded(self):
        with mock.patch.object(lx.os, "name", "nt"):
            self.assertEqual(lx.auto_sidecar_flags(self._cmd("a cat"), {"metadata": True}), [])

    def test_long_prompt_file_switches_to_sidecar(self):
        conflicts = []
        with mock.patch.object(lx.os, "name", "nt"):
            flags = lx.auto_sidecar_flags(self._cmd("海边散步。" * 6000), {"metadata": True}, conflicts)
        self.assertEqual(flags, ["--metadata", "sidecar"])
        self.assertEqual(conflicts[0]["id"], "metadata_auto_sidecar")

    def test_respects_old_tela_explicit_mode_and_other_os(self):
        long_cmd = self._cmd("x" * 40000)
        with mock.patch.object(lx.os, "name", "nt"):
            self.assertEqual(lx.auto_sidecar_flags(long_cmd, {"metadata": False}), [])
            self.assertEqual(lx.auto_sidecar_flags(long_cmd + ["--metadata", "none"], {"metadata": True}), [])
        with mock.patch.object(lx.os, "name", "posix"):
            self.assertEqual(lx.auto_sidecar_flags(long_cmd, {"metadata": True}), [])

    def test_staged_output_brings_its_sidecar_along(self):
        staged = self.tmp / "stage_1.mp4"
        staged.write_bytes(b"v")
        staged.with_suffix(".json").write_text("{}", encoding="utf-8")
        final = self.tmp / "out" / "多段视频_1.mp4"
        gr._finalize_render_out_path(staged, final, True)
        self.assertTrue(final.is_file())
        self.assertTrue(final.with_suffix(".json").is_file())
        self.assertFalse(staged.with_suffix(".json").exists())


if __name__ == "__main__":
    unittest.main()

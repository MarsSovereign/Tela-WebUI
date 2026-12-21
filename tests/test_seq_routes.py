"""Local: 多段 故事板树谱 — switching a whole route, stills, kept versions, packs with several routes."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from studio import segments


class RouteTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.proj = Path(self._tmp.name) / "p1"
        self.proj.mkdir()
        self.cuts: list[tuple[str, int, int]] = []
        data = {}
        for sid, keys, src in (("a", ("a1", "a2"), None), ("b", ("b1", "b2"), "a"), ("c", ("c1",), "b")):
            takes = []
            for n, k in enumerate(keys, 1):
                raw = self.proj / f"{k}.mp4"
                raw.write_bytes(b"raw")
                srcs = [{"key": f"{src}{n if src == 'a' else 2}", "sid": src, "no": n, "dir": "prev"}] if src else []
                takes.append({"key": k, "fp": k, "raw": str(raw), "no": n, "frames": 141 if src else 124, "srcs": srcs})
            data[sid] = {"takes": takes, "active": keys[-1], "raw": takes[-1]["raw"]}
        self._save(data)

    def _save(self, data: dict) -> None:
        (self.proj / "manifest.json").write_text(json.dumps(data), encoding="utf-8")

    def _man(self) -> dict:
        return json.loads((self.proj / "manifest.json").read_text(encoding="utf-8"))

    def _take(self, sid: str, key: str) -> dict:
        return next(t for t in self._man()[sid]["takes"] if t["key"] == key)

    def _apply(self, *segs: dict, keep_tail: bool = True) -> dict:
        def cut(_ff, _src, out, start, _keep, end_frame=None, **_k):
            self.cuts.append((out.name, start, end_frame))
            out.write_bytes(b"body")
        with patch.object(segments, "trim_clip", cut):
            return segments.apply_route(self.proj, "ffmpeg", [dict(s) for s in segs], keep_tail)

    A = {"id": "a", "key": "a2", "seconds": 5}
    B = {"id": "b", "key": "b2", "seconds": 5, "continue_prev": True, "ctx": 22}
    C = {"id": "c", "key": "c1", "seconds": 5, "continue_prev": True, "ctx": 22}

    def test_picks_versions_and_cuts_only_what_changed(self) -> None:
        self.assertEqual(self._apply(self.A, self.B, self.C)["recut"], 3)
        self.assertEqual(self._take("b", "b2")["span"], [22, 141])
        self.cuts.clear()
        res = self._apply({**self.A, "key": "a1"}, {**self.B, "key": "b1"}, self.C)
        self.assertEqual(res["active"], {"a": "a1", "b": "b1", "c": "c1"})
        self.assertEqual([c[0] for c in self.cuts], ["a1_body.mp4", "b1_body.mp4"])
        man = self._man()
        self.assertEqual((man["a"]["active"], man["b"]["active"]), ("a1", "b1"))
        self.assertTrue(man["b"]["raw"].endswith("b1.mp4"))
        self.assertTrue(man["b"]["body"].endswith("b1_body.mp4"))

    def test_the_points_belong_to_the_route(self) -> None:
        self._apply(self.A, {**self.B, "trim": [None, 60]})
        self.assertEqual((self._take("b", "b2")["span"], self._take("b", "b2")["out_f"]), ([22, 60], 60))
        self._apply(self.A, {**self.B, "trim": [None, None]}, self.C)
        self.assertEqual(self._take("b", "b2")["span"], [22, 141])
        self.assertNotIn("out_f", self._take("b", "b2"))

    def test_the_next_card_names_the_cut_it_hangs_on(self) -> None:
        self._apply(self.A, {**self.B, "trim": [None, 60]}, self.C)
        self.assertEqual(self._take("c", "c1")["body_key"], '22:141:"b2@60"')

    def test_a_remade_card_locks_both_neighbours(self) -> None:
        # a -> x (no clip yet) -> c: c is what x will end on, so it plays from its very first frame
        self._apply(self.A, {"id": "x", "key": "", "seconds": 5, "continue_prev": True, "continue_next": True, "ctx": 22, "ctx_next": 22},
                    {"id": "c", "key": "c1", "seconds": 5})
        self.assertEqual((self._take("c", "c1")["span"], self._take("c", "c1")["locks"]), ([0, 141], [True, False]))

    def test_a_deleted_version_falls_back_to_the_main_one(self) -> None:
        self.assertEqual(self._apply({**self.A, "key": "gone"})["active"], {"a": "a2"})

    def test_a_card_whose_neighbour_has_no_clip_keeps_its_cut(self) -> None:
        self._apply(self.A, self.B, self.C)
        self.cuts.clear()
        self._apply(self.A, {"id": "new", "key": "", "seconds": 5, "continue_prev": True, "ctx": 22}, self.C)
        self.assertEqual(self.cuts, [])

    def test_a_failed_cut_leaves_a_readable_manifest(self) -> None:
        with patch.object(segments, "trim_clip", side_effect=RuntimeError("no")), self.assertRaises(RuntimeError):
            segments.apply_route(self.proj, "ffmpeg", [dict(self.A)], True)
        self.assertEqual(set(self._man()), {"a", "b", "c"})

    def test_still_is_made_once_and_goes_with_its_version(self) -> None:
        made = []

        def fake(cmd):
            made.append(cmd)
            Path(cmd[-1]).write_bytes(b"jpg")
        with patch.object(segments, "_run", fake):
            p = segments.take_poster(self.proj, "ffmpeg", "a", "a1")
            self.assertEqual(segments.take_poster(self.proj, "ffmpeg", "a", "a1"), p)
            self.assertIsNone(segments.take_poster(self.proj, "ffmpeg", "a", "nope"))
            self.assertIsNone(segments.take_poster(self.proj, "ffmpeg", "zz", "a1"))
        self.assertEqual(len(made), 1)
        segments.delete_take(self.proj, self.proj / "videos", "a", "a1", False)
        self.assertFalse(p.exists())

    def test_pack_carries_the_media_of_every_route(self) -> None:
        pic, pic2 = self.proj / "one.png", self.proj / "two.png"
        pic.write_bytes(b"1")
        pic2.write_bytes(b"2")
        card = lambda p: {"id": "s", "prompt": "x", "assets": [{"kind": "image", "path": str(p), "name": p.name}]}  # noqa: E731
        ui = {"name": "n", "rid": "r1", "segs": [card(pic)],
              "routes": [{"id": "r1", "name": "main"}, {"id": "r2", "name": "b", "segs": [card(pic), card(pic2)], "active": {"s": "k"}}]}
        packed = segments.export_pack(ui, self.proj)
        self.assertEqual((packed["files"], packed["missing"]), (2, []))
        back = segments.import_pack(Path(packed["path"]), lambda name, data: {"path": f"/up/{data.decode()}", "url": "/u"})
        other = back["ui"]["routes"][1]
        self.assertEqual([s["assets"][0]["path"] for s in other["segs"]], ["/up/1", "/up/2"])
        self.assertNotIn("active", other)


if __name__ == "__main__":
    unittest.main()

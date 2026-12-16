"""Offline integration tests. Pass FENJUE_ROOT to test a staged sibling bundle."""
import os
from pathlib import Path
import tempfile
import unittest

from resolve_fenjue_director import ASSETS, DEFAULT, ROUTES, resolve
from shensi_bridge import prompt_duration_seconds


class DirectorTests(unittest.TestCase):
    root = Path(os.environ.get("FENJUE_ROOT", DEFAULT))

    def test_selected_only(self):
        for task, skill in ROUTES.items():
            with self.subTest(task=task):
                docs = resolve(self.root, task)
                self.assertIn("references/original/references/fenjue-routing.md", docs)
                self.assertEqual([p for p in docs if p.endswith("/SKILL.md")],
                                 [f"references/original/skills/{skill}/SKILL.md"])
                files = [Path(p).name for p in docs]
                self.assertEqual("cinematic.md" in files, task in ("action", "mixed"))
                self.assertEqual("game.md" in files, task in ("game", "mixed-game"))
                self.assertEqual("human-eye-calibration.md" in files, task == "impact")
                self.assertEqual("video-director-v2.md" in files, task == "manju")

    def test_assets(self):
        for key, stem in ASSETS.items():
            docs = resolve(self.root, "assets", key)
            self.assertIn(f"references/original/references/assets/{stem}.md", docs)

    def test_rereads_and_fails_closed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with self.assertRaises(OSError):
                resolve(root, "drama")
            for name in resolve(self.root, "drama"):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((self.root / name).read_bytes())
            key = "references/original/skills/super-video-director/SKILL.md"
            with (root / key).open("a", encoding="utf-8") as stream:
                stream.write("\nLIVE_TEST")
            self.assertTrue(resolve(root, "drama")[key].endswith("LIVE_TEST"))
            with self.assertRaises(OSError):
                resolve(root, "mixed")

    def test_music_bars(self):
        prompt = ("[歌曲与歌词锚点]（00:45-01:10）\n[画面内容]：\n"
                  "（00:00.0-00:06.5｜第1-4小节）远景\n"
                  "（00:06.5-00:25.0｜第5-16小节）全景")
        self.assertEqual(prompt_duration_seconds(prompt), 25)

    def test_timecodes(self):
        for heading in ("[画面内容]：", "[动作分镜序列]", "【动作分镜序列】"):
            prompt = ("[歌曲与歌词锚点]（01:00-01:09）\n" + heading +
                      "\n（00:00-00:03）起步\n（00:03-00:07.5）停步\n[声音设计]\n（00:01-00:02）脚步")
            self.assertEqual(prompt_duration_seconds(prompt), 7.5)
        self.assertIsNone(prompt_duration_seconds("[动作分镜序列]\n无计时"))
        with self.assertRaises(ValueError):
            prompt_duration_seconds("[画面内容]\n（00:00-00:04）\n（00:03-00:05）")


if __name__ == "__main__":
    unittest.main()

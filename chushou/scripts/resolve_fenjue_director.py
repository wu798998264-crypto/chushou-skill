"""Read the selected director from the installed Fenjue bundle, without caching."""
import argparse
from pathlib import Path
import re
import sys

ROUTES = {
    "router": "fenjue-router",
    "drama": "super-video-director", "mixed": "super-video-director",
    "mixed-game": "super-video-director",
    "action": "action-director", "game": "action-director",
    "mv": "music-video-director", "singing": "music-video-director",
    "manju": "manju-visual-assets", "assets": "manju-visual-assets",
    "impact": "visual-impact-director",
}
ASSETS = {
    "real": "asset-prompts", "3d": "asset-prompts-3d", "comic": "manju-image-assets",
    "character": "industrial-character", "scene": "guoman-scene", "blocking": "blocking-sketch",
}
DEFAULT = Path(__file__).resolve().parents[2] / "fenjue"


def resolve(root, task, asset=None):
    root = Path(root).resolve(strict=True)
    if task not in ROUTES or (asset and (task != "assets" or asset not in ASSETS)):
        raise ValueError("请按任务选择入口和资产类型")
    docs = {}

    def read(relative):
        path = (root / relative).resolve(strict=True)
        if not path.is_relative_to(root) or path.suffix.lower() != ".md":
            raise ValueError("焚决参考超出技能目录或类型不符")
        text = path.read_text(encoding="utf-8-sig").strip()
        if not text:
            raise ValueError(f"焚决文件为空 {relative}")
        docs[path.relative_to(root).as_posix()] = text
        return text

    main = read("SKILL.md")
    if not re.search(r"(?m)^name:\s*fenjue\s*$", main):
        raise ValueError("未找到焚决总入口")
    index = "references/entry-index.md"
    sections = re.split(r"(?m)(?=^## )", read(index))
    skill = ROUTES[task]
    matches = [s for s in sections if "`" + skill + "`" in s.partition("\n")[0]]
    if len(matches) != 1:
        raise ValueError(f"请从焚决当前索引重新确认入口 {skill}")
    section = matches[0].strip()
    docs[index] = section
    entries, required = [], []
    for line in section.splitlines():
        paths = re.findall(r"`(references/original/[^`\n]+\.md)`", line)
        if re.match(r"^-\s*入口", line):
            entries.extend(paths)
        if re.match(r"^-\s*必读", line):
            required.extend(paths)
    if len(entries) != 1 or not entries[0].endswith("/" + skill + "/SKILL.md"):
        raise ValueError(f"入口路径与 {skill} 不匹配，请按最新版索引核对")
    routing = "references/original/references/fenjue-routing.md"
    for path in dict.fromkeys([routing, *required]):
        read(path)
    director = read(entries[0])
    if not re.search(r"(?m)^name:\s*"+re.escape(skill)+r"\s*$", director):
        raise ValueError("所选导演与正文身份不一致")
    if task in ("action", "mixed", "game", "mixed-game"):
        kind = "game" if task in ("game", "mixed-game") else "cinematic"
        read(f"references/original/skills/action-director/references/{kind}.md")
    if task in ("manju", "assets"):
        name = "video-director-v2" if task == "manju" else ASSETS[asset or "real"]
        read(f"references/original/references/assets/{name}.md")
    return docs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("task", choices=ROUTES)
    parser.add_argument("--asset", choices=ASSETS, help="仅 assets 使用，默认 real")
    parser.add_argument("--root", type=Path, default=DEFAULT)
    args = parser.parse_args()
    try:
        docs = resolve(args.root, args.task, args.asset)
    except (OSError, ValueError) as exc:
        parser.exit(2, f"焚决读取未完成，请核对安装目录和当前索引。{exc}\n")
    sys.stdout.reconfigure(encoding="utf-8")
    print(f"任务 {args.task} · 主入口 {ROUTES[args.task]}")
    for name, content in docs.items():
        print(f"\n--- {name} ---\n{content}")


if __name__ == "__main__":
    main()

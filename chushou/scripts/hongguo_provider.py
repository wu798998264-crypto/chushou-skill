"""Fruitknife 3.6.0 catalog and episode sources. No browser profile reuse."""
import time
import uuid
import json
import math
import os
from html.parser import HTMLParser
from pathlib import Path
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request
import urllib.error

from download_video import DownloadError, extract_url, host_matches, safe_error

ROOT = Path(__file__).resolve().parent
UPSTREAM = "fruitknife-3.6.0"
QUALITIES = ("360p", "480p", "540p", "720p", "1080p")
FULL_FALLBACK_ROUTES = ("official_full_episode_fallback", "openhongguo_full_episode_fallback")
HOSTS = ("novelquickapp.com", "hongguoduanju.com", "fanqienovel.com", "fqnovel.com")
PUBLIC_SITE = "https://hongguoduanju.com"


class PublicVideoLinks(HTMLParser):
    def __init__(self, page_url, episode_id):
        super().__init__()
        self.page_url = page_url
        self.episode_id = episode_id
        self.links = {}

    def handle_starttag(self, tag, attrs):
        field = {"video": "src", "source": "src", "a": "href"}.get(tag)
        value = dict(attrs).get(field)
        if not value:
            return
        url = urllib.parse.urljoin(self.page_url, value)
        match = re.fullmatch(re.escape(PUBLIC_SITE + "/video/public/" + self.episode_id + "/")
                             + r"(\d+p)\.mp4", url)
        if match and match[1] in (*QUALITIES, "360p"):
            self.links[match[1]] = url


class NoPageRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class QualityUnavailable(DownloadError):
    """The official episode is available but has no published file in this tier."""


def public_page(path, timeout):
    try:
        request = urllib.request.Request(PUBLIC_SITE + path, headers={"Accept": "text/html"})
        with urllib.request.build_opener(NoPageRedirect()).open(request, timeout=timeout) as response:
            raw = response.read(4_000_001)
            if len(raw) > 4_000_000 or response.headers.get_content_type() != "text/html":
                raise DownloadError("红果官网页面格式异常")
        html = raw.decode("utf-8")
        match = re.search(r"(?:window\.)?_ROUTER_DATA\s*=\s*", html)
        if not match:
            raise DownloadError("红果官网未公布可核对的分集资料")
        state, _ = json.JSONDecoder().raw_decode(html[match.end():])
        data = state["loaderData"]
        if not isinstance(data, dict):
            raise DownloadError("红果官网页面缺少分集资料")
        return html, data
    except urllib.error.HTTPError as exc:
        raise DownloadError(f"红果官网返回 HTTP {exc.code}") from exc
    except (KeyError, TypeError, UnicodeError, json.JSONDecodeError, OSError) as exc:
        raise DownloadError("无法读取红果官网的公开分集资料") from exc


def share_url(value):
    # Some chat clients escape the colon and flatten line breaks on paste.
    text = re.sub(r"https\\?:\\?/\\?/", "https://", str(value), flags=re.I)
    text = re.split(r"复制本条消息|复制此链接|复制这条消息", text, 1)[0]
    return extract_url(text).split("\\", 1)[0]


def is_hongguo_source(value):
    if re.fullmatch(r"\d{6,25}", str(value).strip()):
        return True
    try:
        host = urllib.parse.urlsplit(share_url(value)).hostname or ""
        return any(host_matches(host.lower(), domain) for domain in HOSTS)
    except ValueError:
        return False


def parse_episodes(value, total, all_episodes=False):
    if all_episodes:
        if value:
            raise DownloadError("Use either episode selection or all episodes")
        return list(range(1, total + 1))
    if not value:
        raise DownloadError("Specify --episodes or --all-episodes")
    selected = set()
    for part in str(value).replace("，", ",").split(","):
        match = re.fullmatch(r"\s*(\d+)(?:\s*-\s*(\d+))?\s*", part)
        if not match:
            raise DownloadError("Invalid episode range; use 1,3-5")
        start, end = int(match[1]), int(match[2] or match[1])
        if start < 1 or end < start or end > total:
            raise DownloadError(f"Episode range must be between 1 and {total}")
        selected.update(range(start, end + 1))
    return sorted(selected)


class HongguoClient:
    download_mode = "fruitknife_3_6_0"

    def prepare_episode(self, source, destination, key):
        return self._call("prepare", source=str(source), destination=str(destination), key=key.hex())

    def __init__(self, timeout=30):
        self.timeout = timeout
        self.episodes = {}
        self.series_id = None
        self.public_only = False
        self.native = False
        self.nearby = []
        self._prefetched = {}
        root = Path(os.environ.get("CHUSHOU_RUNTIME_ROOT", str(ROOT.parent / "runtime"))).resolve()
        self.cache = root / "hongguo" / "device.json"
        self.pause = self.cache.with_name("playback-wait.json")
        self.public_detail = None

    def _call(self, action, **args):
        node = os.environ.get("SHENSI_NODE_PATH") or os.environ.get("CHUSHOU_NODE_PATH") or shutil.which("node")
        if not node:
            raise DownloadError("红果下载需要 Node.js 22+；神思使用随包 Node，本地触手请安装 Node.js")
        env = {k: v for k, v in os.environ.items() if k not in ("NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE")}
        if action in ("inspect", "resolve", "search", "native") and self.pause.is_file():
            pause = json.loads(self.pause.read_text(encoding="utf-8"))
            seconds = math.ceil(pause["until"] - time.time())
            browsing = action == "search" or (action == "inspect" and args.get("allowListing") and not args.get("publicOnly"))
            local = browsing and args.get("catalogSource") == "local"
            if seconds > 0 and not local and not (browsing and pause.get("code") in {"ANONYMOUS_LIMITED", "TRANSPORT"}):
                raise DownloadError(f"红果队列已暂停，请在 {seconds} 秒后继续（{pause['code']}）")
        result = subprocess.run([node, str(ROOT / "hongguo_vendor" / "cli.cjs")],
                                input=json.dumps({"action": action, "cacheFile": str(self.cache), **args}, ensure_ascii=False),
                                capture_output=True, text=True, encoding="utf-8", errors="replace",
                                timeout=max(60, self.timeout * 10), shell=False, env=env)
        if result.returncode:
            try:
                detail = json.loads(result.stderr)
            except ValueError:
                raise DownloadError(safe_error(result.stderr)) from None
            code = detail.get("code", "UNKNOWN")
            if code in {"ANONYMOUS_LIMITED", "AUTHENTICATION_REQUIRED", "CHALLENGE_REQUIRED", "RATE_LIMITED",
                        "DEVICE_REJECTED", "SIGNATURE_REJECTED", "SOURCE_REJECTED", "TRANSPORT"}:
                wait = max(60, math.ceil(detail.get("retryAfterMs", 0) / 1000))
                self.pause.parent.mkdir(exist_ok=True, parents=True)
                temp = self.pause.with_suffix("." + uuid.uuid4().hex + ".tmp")
                temp.write_text(json.dumps({"until": time.time() + wait, "code": code}), encoding="utf-8")
                temp.replace(self.pause)
            error = DownloadError(safe_error(detail.get("message", "下载未完成")) + " (" + code + ")")
            error.code = code
            raise error
        try:
            return json.loads(result.stdout)
        except ValueError as exc:
            raise DownloadError("红果下载器未返回有效JSON") from exc

    def search(self, keyword, cursor="", catalog_source="auto"):
        if re.fullmatch(r"\d{6,25}", str(keyword).strip()) or re.search(r"https?\\?:", str(keyword), re.I):
            detail = self.inspect(keyword, catalog_source=catalog_source, allow_listing=True)
            card = {k: detail[k] for k in ("series_id", "title", "total_episodes")}
            return {"status": "search_ready", "provider": "hongguo", "keyword": detail["title"],
                    "items": [card], "cursor": "0", "has_more": False,
                    "catalog_source": detail["catalog_source"], "engine": detail.get("engine"),
                    "warning": detail.get("warning"), "upstream_commit": UPSTREAM}
        result = self._call("search", keyword=keyword, cursor=cursor or "1", catalogSource=catalog_source)
        return {"status": "search_ready", "provider": "hongguo", "keyword": keyword,
                "items": result.get("items", []), "cursor": str(result.get("nextOffset", 0)), "catalog_source": result.get("catalogSource", "app"),
                "has_more": bool(result.get("hasMore")), "warning": result.get("warning") or None,
                "engine": result.get("engine"), "upstream_commit": UPSTREAM}

    def inspect(self, source, public_only=False, *, catalog_source="auto", allow_listing=False):
        if not is_hongguo_source(source):
            raise DownloadError("请输入红果分享链接或已核对剧集编号")
        self.public_only = public_only
        if public_only and catalog_source != "auto":
            raise DownloadError("官网公开片源须联网核验，不能与只读目录并用")
        result = self._call("inspect", source=source, publicOnly=public_only, catalogSource=catalog_source, allowListing=allow_listing)
        self.native = not public_only and result.get("engine") == "mydouyin"
        if result.get("catalogOnly"):
            if not allow_listing or public_only:
                raise DownloadError("仅取得官网目录，尚未取得下载所需的分集编号")
            self.episodes = {}
            self.series_id = None
            return {"provider": "hongguo", "catalog_source": "web", "catalog_only": True,
                    "series_id": result["series_id"], "title": result["series_title"], "episodes": [],
                    "total_episodes": result["total_episodes"], "visible_links": result["publicLinks"], "warning": result["warning"]}
        self._prefetched = {row["vid"]: row for row in result.pop("prefetched", [])}
        self.nearby = []
        episodes = result.get("episodes", [])
        if not episodes or any(not re.fullmatch(r"\d{6,25}", str(e.get("vid", ""))) for e in episodes):
            raise DownloadError("红果未返回有效集表")
        if len({e["vid"] for e in episodes}) != len(episodes) or any(e.get("vid_index") != i for i, e in enumerate(episodes, 1)):
            raise DownloadError("返回集表顺序或分集身份无效")
        self.episodes = {str(e["vid"]): {**e, "episode": number} for number, e in enumerate(episodes, 1)}
        self.series_id = result["series_id"]
        self.public_detail = None
        return {"provider": "hongguo", "series_id": result["series_id"], "title": result["series_title"],
                "catalog_source": result.get("catalogSource", "app"), "catalog_only": False, "warning": result.get("warning"),
                "source_url": share_url(source) if not str(source).strip().isdigit() else None,
                "total_episodes": len(episodes), "episodes": [{"episode": i, "video_id": str(e["vid"]),
                "title": e.get("title", ""), "source_episode_index": e.get("vid_index"), "locked": bool(e.get("locked"))} for i, e in enumerate(episodes, 1)],
                **({"public_episodes": result["publicEpisodes"]} if public_only else {}),
                "engine": result.get("engine"), "upstream_commit": UPSTREAM}

    def transfer(self, media, destination):
        if media.get("native_task"):
            result = self._call("native", destination=str(destination), **media["native_task"])
            media["available_qualities"] = result["availableQualities"]
            media["reported_duration_seconds"] = result["duration"]
            return {"method": "mydouyin", "bytes": result["bytes"], "attempts": 1}
        return self._call("transfer", url=media["url"], backupUrl=media.get("backup_url"), destination=str(destination))

    def public_episode(self, number, quality, *, allow_fallback=False, fallback_only=False):
        if fallback_only and not (allow_fallback and quality == "720p"):
            raise DownloadError("仅默认清晰度可使用完整 360p 兜底")
        series_id = str(self.series_id)
        if not re.fullmatch(r"\d{6,25}", series_id):
            raise DownloadError("红果官网剧号无效")
        if self.public_detail is None:
            _, state = public_page("/detail?series_id=" + series_id, self.timeout)
            entry = state.get("detail_page")
            if not isinstance(entry, dict) or not isinstance(entry.get("seriesDetail"), dict):
                raise DownloadError("红果官网未公布可核对的分集目录")
            self.public_detail = entry["seriesDetail"]
        detail = self.public_detail
        ids = detail.get("vid_list")
        accessible = detail.get("accessible_episode_cnt")
        if (str(detail.get("series_id")) != series_id or detail.get("episode_cnt") != len(self.episodes)
                or not isinstance(ids, list) or type(accessible) is not int
                or not 1 <= number <= min(len(ids), accessible)):
            raise DownloadError("红果官网未公开这集可核对的播放页")
        episode_id = ids[number - 1]
        if not isinstance(episode_id, str) or not re.fullmatch(r"[\w-]{1,100}", episode_id, flags=re.ASCII):
            raise DownloadError("红果官网分集标识无效")
        path = f"/player/{series_id}/{episode_id}"
        html, state = public_page(path, self.timeout)
        player = state.get("player_(series_id)/(vid)/page") or state.get("player_(series_id)/page") or {}
        if not isinstance(player, dict) or str(player.get("series_id")) != series_id or player.get("vid") != episode_id:
            raise DownloadError("红果官网返回的播放页与所选集不一致")
        links = PublicVideoLinks(PUBLIC_SITE + path, episode_id)
        links.feed(html)
        available = [tier for tier in QUALITIES if tier in links.links]
        use_fallback = quality == "720p" and allow_fallback and (fallback_only or quality not in available) and "360p" in links.links
        if (quality not in available or fallback_only) and not use_fallback:
            listed = "、".join(links.links) or "无"
            raise QualityUnavailable(f"第{number}集缺少 {quality} 公开文件。官网链接标注：{listed}。")
        seo = player.get("publicVideoSeo")
        if not isinstance(seo, dict):
            raise DownloadError("红果官网缺少正片资料")
        seconds = seo.get("durationSeconds")
        if (seo.get("available") is not True or str(seo.get("seriesId")) != series_id
                or type(seconds) not in (int, float) or not math.isfinite(seconds) or seconds <= 0):
            raise DownloadError("红果官网未公布可核对的正片时长")
        referer = PUBLIC_SITE + path
        return {"url": links.links["360p" if use_fallback else quality], "referer": referer,
                "reported_duration_seconds": seconds, "available_qualities": available,
                "source_route": "official_full_episode_fallback" if use_fallback else "official_public_file"}

    def resolve_episode(self, video_id, quality=None):
        episode = self.episodes.get(str(video_id))
        if not episode:
            raise DownloadError("请先核对集表，再取流")
        try:
            if episode.get("locked"):
                raise DownloadError("来源未授权播放所选分集")
            if self.native and not self.public_only:
                return {"fruitknife": True, "source_route": "mydouyin",
                        "reported_duration_seconds": episode.get("duration"),
                        "native_task": {"seriesId": self.series_id, "videoId": str(video_id),
                                        "episode": episode["episode"], "quality": quality or "720p"}}
            result = self._call("resolve", videoId=str(video_id), episode=episode["episode"], seriesId=self.series_id,
                                quality=quality, allowFallback=quality is None, publicOnly=self.public_only,
                                nearby=self.nearby, reuse=self._prefetched.pop(str(video_id), None))
            for entry in result.pop("prefetched", []):
                self._prefetched[entry["vid"]] = entry
        except DownloadError as exc:
            if self.public_only or getattr(exc, "code", "") not in ("", "QUALITY_UNAVAILABLE"):
                raise
            reason = str(exc)
            if (("网页取流失败：红果未返回所请求的剧集" in reason or "来源未提供所选" in reason)
                    and not re.search(r"\b(?:401|403|429)\b|限流|授权|登录", reason)):
                return self.public_episode(episode["episode"], quality or "720p")
            raise
        declared = str(result.get("quality") or "").lower().removesuffix("p")
        full_fallback = quality is None and declared == "360" and result.get("sourceRoute") in FULL_FALLBACK_ROUTES
        if declared.isdecimal() and declared + "p" != (quality or "720p") and not full_fallback:
            return self.public_episode(episode["episode"], quality or "720p")
        return {"url": result["url"], "fruitknife": True, "backup_url": result.get("backupUrl"), "key": bytes.fromhex(result["key"]) if result.get("key") else None,
                "referer": result.get("referer"), "actual_quality": str(result.get("quality") or "source-best"),
                "reported_duration_seconds": result.get("duration") or None,
                "available_qualities": result.get("availableQualities", []), "source_route": result.get("sourceRoute")}

#!/usr/bin/env python3
"""Short-drama preparation: search, inspect, selected downloads through guoapp.

No GUI is needed. Each completed episode has the same verified manifest and
optional inspection output as download_video.py. Resume verifies file hashes;
an episode missing a valid manifest is downloaded into a new attempt directory.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import uuid

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from download_video import (DownloadError, IncompleteVideoError, contained, digest, direct_download, find_reusable,
                            inspect_asset, now, safe_error, validate_video, write_new_json)
from inspect_video import find_ffmpeg, find_ffprobe
from hongguo_provider import HongguoClient, QUALITIES as DOWNLOAD_QUALITIES, FULL_FALLBACK_ROUTES, QualityUnavailable, ROOT, UPSTREAM, parse_episodes

def ffmpeg_path(value=None):
    from chushou_runtime import activate_packages, ensure_runtime
    activate_packages()
    bundled = ROOT.parent / "runtime" / "ffmpeg" / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg")
    if not value and not bundled.is_file() and sys.platform == "win32":
        candidate = ROOT.parent / "yunx-port" / "resources" / "ffmpeg" / "ffmpeg.exe"
        if candidate.is_file():
            bundled = candidate
    try:
        return find_ffmpeg(value or (str(bundled) if bundled.is_file() else None))
    except ValueError:
        if value:
            raise
        ensure_runtime()
        return find_ffmpeg(None)


def save_optional(path, data):
    if path:
        path = Path(path).expanduser().resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        # An explicit export may update its own JSON, never a downloaded video.
        temporary = path.with_name(path.name + "." + uuid.uuid4().hex[:8] + ".tmp")
        temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        temporary.replace(path)


def verify_episode_duration(actual, expected):
    if expected is None:
        return
    expected = float(expected)
    if math.isfinite(expected) and expected > 0 and actual + max(1.0, expected * 0.02) < expected:
        raise IncompleteVideoError(f"下载视频仅有 {actual:.2f} 秒，来源整集时长为 {expected:.2f} 秒，未作为完整剧集保存", actual, expected)


def download_validated(media, partial, video, client, ffmpeg, ffprobe, timeout):
    if media.get("fruitknife"):
        transport = client.transfer(media, partial)
    else:
        transport = direct_download(media["url"], partial, media.get("referer") or "https://novelquickapp.com/", timeout)
    key = media.get("key")
    if key and hasattr(client, "prepare_episode"):
        client.prepare_episode(partial, video, key)
    elif key:
        command = [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-n",
                   "-decryption_key", key.hex(), "-protocol_whitelist", "file,pipe", "-i", str(partial),
                   "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", str(video)]
        process = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 text=True, encoding="utf-8", errors="replace", timeout=600, shell=False)
        if process.returncode:
            raise DownloadError("Playback preparation failed: " + safe_error(process.stderr.replace(key.hex(), "[key withheld]")))
    else:
        partial.rename(video)
    info = validate_video(video, ffmpeg, ffprobe, media.get("reported_duration_seconds"))
    verify_episode_duration(info["duration_seconds"], media.get("reported_duration_seconds"))
    return transport, info


def download_selection(source, out_dir, episodes=None, all_episodes=False, quality=None,
                       download_only=True, ffmpeg=None, ffprobe=None, timeout=30,
                       interval=1.0, timestamps=None, client=None, public_only=False):
    if public_only:
        if all_episodes or quality not in (None, "360p"):
            raise DownloadError("官网公开集只能选择 360p，不能与全集参数并用")
        quality = "360p"
    allow_fallback = quality is None
    quality = "720p" if allow_fallback else quality
    if quality not in DOWNLOAD_QUALITIES or timeout <= 0 or interval <= 0:
        raise DownloadError("Quality, timeout or inspection interval is invalid")
    client = client or HongguoClient(timeout)
    series = client.inspect(source, public_only=True) if public_only else client.inspect(source)
    selected = (series["public_episodes"] if public_only and not episodes
                else parse_episodes(episodes, series["total_episodes"], all_episodes))
    if public_only and (not selected or not set(selected).issubset(series["public_episodes"])):
        raise DownloadError("所选集次不在官网当前公开范围，未更换集号")
    if any(series["episodes"][number-1].get("locked") for number in selected):
        raise DownloadError("所选集次含未授权播放的分集")
    ffmpeg = ffmpeg_path(ffmpeg)
    ffprobe = find_ffprobe(ffprobe, ffmpeg)
    requested = Path(out_dir).expanduser().resolve()
    preference = quality
    directory = contained(requested / ("hongguo-" + series["series_id"]) / preference, requested)
    directory.mkdir(parents=True, exist_ok=True)
    batch_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:8]
    # Do not retain share-page transport URLs or transient playback materials.
    provenance = {key: series[key] for key in ("provider", "series_id", "title", "source_url", "total_episodes", "episodes", "upstream_commit")}
    catalog = directory / ("series-" + batch_id + ".json")
    write_new_json(catalog, provenance)
    results = []
    for position, number in enumerate(selected):
        episode = series["episodes"][number - 1]
        video_id = episode["video_id"]
        identity = {"provider": "hongguo", "series_id": series["series_id"], "video_id": video_id,
                    "episode": number, "requested_quality": preference}
        if public_only:
            identity["public_only"] = True
        request_hash = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        episode_dir = contained(directory / (f"episode-{number:04d}-" + request_hash[:8]), directory)
        episode_dir.mkdir(exist_ok=True)
        manifest_path, manifest = find_reusable(episode_dir, request_hash)
        if manifest:
            metadata = manifest.get("metadata") if isinstance(manifest.get("metadata"), dict) else {}
            dimensions = (metadata.get("width"), metadata.get("height"))
            cached_quality = manifest.get("actual_quality")
            full_fallback = (allow_fallback and cached_quality == "360p" and manifest.get("source_route") in FULL_FALLBACK_ROUTES
                             and metadata.get("has_audio") and metadata.get("validation") == "full_video_and_available_audio_decode"
                             and isinstance(manifest.get("expected_duration_seconds"), (int, float))
                             and abs(metadata.get("duration_seconds", 0) - manifest["expected_duration_seconds"]) <= max(1.0, manifest["expected_duration_seconds"] * 0.02))
            if (manifest.get("source_route") == "official_public_player" or cached_quality != quality and not full_fallback
                    or not all(type(n) is int and n > 0 for n in dimensions) or f"{min(dimensions)}p" != cached_quality):
                manifest_path, manifest = None, None
        reused = manifest is not None
        run_dir = manifest_path.parent if reused else episode_dir / ("video-" + batch_id + "-" + uuid.uuid4().hex[:6])
        if not reused:
            run_dir.mkdir(exist_ok=False)
        attempts = []
        def attempt(media):
            entry = {"source_route": media.get("source_route"), "expected_duration_seconds": media.get("reported_duration_seconds")}
            attempts.append(entry)
            try:
                transport, info = download_validated(media, partial, video, client, ffmpeg, ffprobe, timeout)
                entry.update(status="validated", duration_seconds=info["duration_seconds"], width=info["width"], height=info["height"])
                return transport, info
            except IncompleteVideoError as exc:
                entry.update(status="truncated", duration_seconds=exc.actual, expected_duration_seconds=exc.expected)
                raise
        try:
            if reused:
                video = contained(manifest["output_path"], run_dir)
            else:
                write_new_json(run_dir / "request.json", {**identity, "created_at": now(), "request_sha256": request_hash,
                                                           "upstream_commit": UPSTREAM})
                try:
                    if isinstance(client, HongguoClient):
                        client.nearby = [{"seriesId": series["series_id"], "episode": n, "quality": quality,
                                          "videoId": series["episodes"][n-1]["video_id"]} for n in selected[position+1:position+8]]
                    media = client.resolve_episode(video_id, None if allow_fallback else quality)
                except QualityUnavailable:
                    if not allow_fallback:
                        raise
                    media = client.public_episode(number, quality, allow_fallback=True)
                partial, video = run_dir / "source.download.part", run_dir / "source.validation.part"
                try:
                    transport, info = attempt(media)
                except IncompleteVideoError:
                    if not allow_fallback or media.get("source_route") in FULL_FALLBACK_ROUTES:
                        raise
                    # Only a proven truncated default-quality file triggers one
                    # complete public 360p attempt; access denials never do.
                    partial.unlink(missing_ok=True)
                    video.unlink(missing_ok=True)
                    media = client.public_episode(number, quality, allow_fallback=True, fallback_only=True)
                    transport, info = attempt(media)
                public_fallback = media.get("source_route") in FULL_FALLBACK_ROUTES
                if media.get("fruitknife") or media.get("source_route") == "official_public_file" or public_fallback:
                    expected = media["reported_duration_seconds"]
                    if not expected or not info.get("has_audio") or abs(info["duration_seconds"] - expected) > max(1.0, expected * 0.02):
                        raise DownloadError("所选分集的音轨或时长与整集不符，未落卡")
                media["actual_quality"] = str(min(info["width"], info["height"])) + "p"
                if media["actual_quality"] != quality and not (
                        allow_fallback and public_fallback and media["actual_quality"] == "360p"):
                    raise DownloadError(f"已选 {quality}，来源文件实测为 {media['actual_quality']}，该档未通过")
                video = video.rename(run_dir / "source.mp4")
                manifest = {**identity, "schema_version": 1, "status": "downloaded", "created_at": now(),
                            "title": f"{series['title']} 第{number}集", "source_url": series["source_url"],
                            "request_sha256": request_hash, "sha256": digest(video), "bytes": video.stat().st_size,
                            "download_mode": getattr(client, "download_mode", "guoapp_2_0_1"), "output_path": str(video), "metadata": info,
                            "requested_quality": preference, "actual_quality": media["actual_quality"],
                            "available_qualities": media.get("available_qualities", []),
                            "quality_fallback": bool(quality and media["actual_quality"] != quality),
                            "expected_duration_seconds": media.get("reported_duration_seconds"),
                            "transport": transport, "source_route": media.get("source_route"), "download_attempts": attempts, "upstream_commit": UPSTREAM}
                manifest_path = run_dir / "manifest.json"
                write_new_json(manifest_path, manifest)
                if partial.exists():
                    partial.unlink()
            inspection = None if download_only else inspect_asset(video, run_dir, ffmpeg, ffprobe,
                                          SimpleNamespace(interval=interval, timestamps=timestamps))
            result = {"episode": number, "video_id": video_id, "status": "reused" if reused else "downloaded",
                      "video": str(video), "manifest": str(manifest_path), "sha256": manifest["sha256"],
                      "metadata": manifest["metadata"], "requested_quality": preference,
                      "available_qualities": [tier for tier in DOWNLOAD_QUALITIES if tier in (manifest.get("available_qualities") or [])],
                      "actual_quality": manifest.get("actual_quality"), "quality_fallback": manifest.get("quality_fallback", False),
                      "source_route": manifest.get("source_route"), "expected_duration_seconds": manifest.get("expected_duration_seconds"),
                      "analysis": inspection.get("analysis") if inspection else None, "inspection": inspection}
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            if not reused:
                for temporary in ("source.download.part", "source.validation.part"):
                    (run_dir / temporary).unlink(missing_ok=True)
            result = {"episode": number, "video_id": video_id, "status": "failed",
                      "error": safe_error(exc), "error_code": getattr(exc, "code", ""), "output_directory": str(run_dir), "download_attempts": attempts}
            write_new_json(run_dir / ("failure-" + uuid.uuid4().hex[:8] + ".json"), {**result, "created_at": now()})
        results.append(result)
        with (directory / "progress.jsonl").open("a", encoding="utf-8") as stream:
            stream.write(json.dumps({"batch_id": batch_id, "at": now(), **result}, ensure_ascii=False) + "\n")
        print(json.dumps({"episode": number, "status": result["status"], "selected_total": len(selected)}, ensure_ascii=False), file=sys.stderr)
        if result["status"] == "failed" and (result.get("error_code") in {
            "ANONYMOUS_LIMITED", "AUTHENTICATION_REQUIRED", "CHALLENGE_REQUIRED", "RATE_LIMITED", "TRANSPORT",
            "DEVICE_REJECTED", "SIGNATURE_REJECTED", "SOURCE_REJECTED", "SDK_INTEGRITY", "SDK_FAILED", "UNSAFE_ENDPOINT"
        } or any(word in result.get("error", "") for word in ("HTTP 401", "HTTP 403", "HTTP 429", "限流", "未授权", "队列已暂停"))):
            break
    good = [item for item in results if item["status"] in ("downloaded", "reused")]
    batch_path = directory / ("batch-" + batch_id + ".json")
    status = "partial_failure" if len(good) != len(selected) else "reused" if all(item["status"] == "reused" for item in good) else "downloaded"
    summary = {"status": status, "provider": "hongguo",
               "series_id": series["series_id"], "title": series["title"], "source_total_episodes": series["total_episodes"],
               "pending_episodes": selected[len(results):], "public_only": public_only,
               "selected_episodes": selected, "completed_episodes": len(good), "failed_episodes": len(results) - len(good),
               "selection_complete": len(good) == len(selected), "catalog": str(catalog), "manifest": str(batch_path),
               "episodes": results, "upstream_commit": UPSTREAM}
    # Preserve the normal single-video handoff fields for one-episode requests.
    if len(results) == 1 and good:
        summary.update({key: good[0][key] for key in ("video", "metadata", "analysis", "inspection")})
    write_new_json(batch_path, summary)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    search = commands.add_parser("search", help="Search a drama name; does not download")
    search.add_argument("--keyword", required=True)
    search.add_argument("--catalog-source", choices=("auto", "web", "local"), default="auto")
    search.add_argument("--cursor", default="")
    search.add_argument("--out")
    search.add_argument("--timeout", type=int, default=30)
    for name in ("inspect", "download"):
        command = commands.add_parser(name)
        source = command.add_mutually_exclusive_group(required=True)
        source.add_argument("--source", help="Share text/link or series_id")
        source.add_argument("--source-file", help="UTF-8 source/share-text file")
        command.add_argument("--timeout", type=int, default=30)
        command.add_argument("--public-only", action="store_true", help="Only currently listed official public 360p episodes")
        if name == "inspect":
            command.add_argument("--catalog-source", choices=("auto", "web", "local"), default="auto")
            command.add_argument("--out")
        else:
            selection = command.add_mutually_exclusive_group()
            selection.add_argument("--episodes", help="1,3-5")
            selection.add_argument("--all-episodes", action="store_true")
            command.add_argument("--quality", choices=DOWNLOAD_QUALITIES, help="Require this exact resolution; default prefers 720p and permits a verified complete public 360p fallback")
            command.add_argument("--out-dir", required=True)
            command.add_argument("--out", help="Optional stable batch summary JSON for later transcription")
            command.add_argument("--ffmpeg")
            command.add_argument("--ffprobe")
            command.add_argument("--inspect", action="store_true", help="Also extract timestamped frames/audio for selected episodes")
            command.add_argument("--interval", type=float, default=1.0)
            command.add_argument("--timestamps")
    args = parser.parse_args()
    try:
        if args.timeout <= 0:
            raise DownloadError("Timeout must be positive")
        client = HongguoClient(args.timeout)
        if args.command == "search":
            result = client.search(args.keyword, args.cursor, args.catalog_source)
        else:
            source = Path(args.source_file).read_text(encoding="utf-8-sig") if args.source_file else args.source
            if args.command == "inspect":
                detail = client.inspect(source, public_only=args.public_only, catalog_source=args.catalog_source, allow_listing=True)
                result = {"status": "catalog_only" if detail.get("catalog_only") else "series_ready", **detail}
            else:
                result = download_selection(source, args.out_dir, args.episodes, args.all_episodes,
                                            args.quality, not args.inspect, args.ffmpeg, args.ffprobe,
                                            args.timeout, args.interval, args.timestamps, client, public_only=args.public_only)
        if getattr(args, "out", None):
            save_optional(args.out, result)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result.get("status") != "partial_failure" else 2
    except KeyboardInterrupt:
        print(json.dumps({"status": "interrupted", "resume": "Repeat the same command; verified episodes will be reused"}), file=sys.stderr)
        return 130
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        error = {"status": "failed", "provider": "hongguo", "error": safe_error(exc), "error_code": getattr(exc, "code", "")}
        if getattr(args, "out", None):
            save_optional(args.out, error)
        print(json.dumps(error, ensure_ascii=False, indent=2), file=sys.stderr)
        return 2


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())

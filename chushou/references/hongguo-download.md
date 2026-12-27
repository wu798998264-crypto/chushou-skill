# 红果短剧下载

使用随包水果刀 3.6.0。支持粘贴红果漫剧短链接及完整分享文案，剧名与目录不符时停止，忽略分享页推荐剧。Windows x64 内置 MyDouyin 0.3.21，剧名搜索、分享链接对应的完整集表和常规分集下载使用同一组件，默认 720p。保留原应用片源及现有 openhongguo 0.4.1 缓存兼容。官网公开集使用隔离访客窗口核对免费范围和可见集号，逐集确认后按 360p 下载。来源见 [组件说明](../scripts/hongguo_vendor/NOTICE.txt) 和 [来源清单](../scripts/hongguo_vendor/UPSTREAM.json)。只下载有权保存的内容。

`search` 和 `inspect` 默认自动查询。`--catalog-source web` 使用官网可见目录，`--catalog-source local` 只查本机曾保存的剧名或整剧编号。神思对应参数为 `catalogSource`，可选 `auto`、`web`、`local`。例如 `python -B scripts/download_drama.py search --keyword "家里家外" --catalog-source web`。官网未返回检索结果时可显示本机记录，按 `catalog_source` 辨别实际来源。`catalog_only` 表示只查到剧名和总集数，不能据此选集，须先用自动目录核对完整分集。`publicOnly` 需要联网核对，不能与只读来源组合。目录最多保存 30 天、160 项，不缓存播放地址。

网站备用流可能只有360p，按实际解码尺寸记录，不把请求的1080p当成结果。未授权、登录不足或限流时停止并准确报错；不自动读取浏览器或水果刀的登录态，不更换匿名设备，不猜付费地址。当前入口仅使用无需登录即可返回的播放地址，需要账号授权的集次不冒称可下载。

先搜索核对同名作品，或从分享链接读取标题及完整集表。指定集次才下载指定集次；明确要求全集才选全集。分享地址仅访问红果及番茄已知站点，不借用浏览器 Cookie、账号或系统登录。首次按原模块注册匿名设备并保存到本机独立 runtime 缓存，不复制原软件的设备或用户资料；拒绝或限流后明确停止，不更换设备重试。缓存不会随安装包发布。

本地技能需要 Python 3.11+、Node.js 22+ 及 FFmpeg/ffprobe；媒体依赖用 python -B scripts/chushou_runtime.py --install 安装到技能自己的 runtime/media 目录，不写系统Python。神思内置触手使用随包 Python、Node.js 和媒体工具，新用户无需另装水果刀或该附件。

```text
python -B scripts/download_drama.py search --keyword "用户指定剧名" --out "项目/搜索.json"
python -B scripts/download_drama.py inspect --source-file "项目/分享.txt" --out "项目/目录.json"
python -B scripts/download_drama.py download --source-file "项目/分享.txt" --episodes "1,3-5" --out-dir "项目/downloads"
python -B scripts/download_drama.py download --source "已核对ID" --all-episodes --out-dir "项目/downloads"
```

神思对话对应 drama_search、drama_inspect、drama_download；普通 download_video 自动识别红果来源。没有明确集数时仅返回目录和 selection_required，不能冒称完成下载。无需把命令拼接进神思对话。

用户明确指定 360p、480p、540p、720p 或 1080p 时传入对应 quality，缺档即报告。只指定集数时，省略 quality，优先 720p；缺档时允许 SDK 或官网实际提供的完整 360p 文件兜底，回执标明实际清晰度。即使来源标注了整集时长，预览片段也必须拒收。网站只公开前几集时不能拿前几集替代所选集。

原线路未列出所选档位或未返回分集时，触手会从官网开放目录定位同一集，检查页面实际公开的视频文件。页面标注档位、解码短边、正片时长和音轨均符合要求后才落卡。如果官网只给出其他档位，任务显示所需档位和已列出的档位；遇到登录、拒绝或限流时保留原错误。

`--quality` 接受 360p、480p、540p、720p、1080p，默认 720p。以实际解码宽高的短边核对档位，来源未提供该档时报告实际结果。下拉选项或 SDK 列出某档，不代表该剧该集已实测下载成功。

## 官网公开集

明确要求只下载官网公开集时，先用 `inspect --public-only` 查看 `public_episodes`，再用 `download --public-only`。可追加 `--episodes "1,2"` 限定范围，禁止与全集或其他画质混用。神思对应参数为 `publicOnly: true`。完整集数和公开集数分开记录，官网没列出的集次不能以其他分集代替。只查目录时不下载视频。

按集顺序下载，MyDouyin 在每次保存前复核整剧、分集编号与所选档位。播放信息在进程内短暂复用，不写入回执。空结果、授权拒绝、限流或连接持续中断时暂停，记录失败集与待处理集。等待后用相同参数及原输出目录继续，神思使用原任务的 resumeJobId。不自动更换身份。

回执列出源站标明的 `available_qualities`、实测 `actual_quality` 和实际宽高。完整音视频通过解码、来源标明的整集时长核对后才可落卡。每集独立记录 SHA-256、清单和音轨。重跑复用符合此次要求、大小和摘要均一致的完整剧集。播放页的预览片段不用于整集交付。

`ANONYMOUS_LIMITED` 表示本次没有获得播放信息。它不能证明设备被封禁。仅在网络故障时做有限重试，授权拒绝、验证和限流立即停止。

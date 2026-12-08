# X 每日选题

每日中文短帖、来源与素材预览。在已配置的 Windows 电脑上，点击有附件选题的「去 X 发帖」，会在 Ego Browser 的 X 编辑器中打开正文并附上本机原片或图片，检查后可手动发布。首次打开时，浏览器可能会询问是否允许打开「X 选题草稿」。

在生成选题包的 Windows 电脑安装并登录 Ego Browser 后，于项目根目录运行一次 `python scripts/draft_bridge.py --install` 即可启用。选题页可以从 GitHub Pages 或本机预览打开。本机按页面版本和选题 ID 从上一级 `Temp` 找到对应的 ZIP 并校验素材。如果在其他设备使用，可从详情页打开 X 网页、复制文案和下载原片。

## 本机预览

在项目根目录运行 `python scripts/preview.py`，然后打开 [本机预览页](http://127.0.0.1:18741/)。启动时会在上一级的 `Temp` 目录选择日期最新的选题包，同一天优先选最近修改的版本。按 Ctrl+C 关闭。要预览某个历史批次，可以运行 `python scripts/preview.py "选题包路径.zip"`。

搜索支持标题、正文、来源名称与网址，空格可组合关键词。详情里的「上一条」「下一条」按当前筛选结果切换。刷新后会回到同一筛选和选题，手机可用浏览器返回键回到列表。收藏、跳过和已发标记保存在当前浏览器中。

## 每日发布

当前一期的数据由 `scripts/batch.py` 从指定的本地候选导出，由 `scripts/publish_pages.py` 交给 Pages 工作流。公开压缩包仅包含本站清单与关联附件。

动效选题先核对作者原帖中实际播放的作品名、动作和官方作品页。原帖与发帖配图可一起预览。若原视频低于发帖画质要求，在选题清单的图片 `media` 中填写 `preview_video`，用原视频代表帧作配图。已达标的视频附件可在 `media` 中填写 `poster`。两种预览素材都提供本地 `file`、`sha256` 和与附件一致的来源页 `source`。

每天北京时间 07:20 启动选题，目标在 08:00 前发布同一期 20 条。先读线上 `data/publication.json` 的 `removed` 与当期反馈中的 `excluded`，按稳定事件 ID 排除。用 `python scripts/merge_selection.py 主清单.json 补稿.json --exclude-file 排除ID数组.json` 按差额续补；合并后核对导出条数。构建前逐条审定公开入选理由，在本地条目用 `public_reason` 填写公开版 `difference` 和 `takeaway`，或用 `true` 确认候选记录中的这两句可直接公开。视频与封面成对提供时在 `media.frame_seconds` 标注取帧秒数；导出会从原片解码该时刻，核验画幅和画面。

详情中的「站主管理 → 移除选题」会打开本仓库的公开管理单。用仓库所有者账号提交后，GitHub Actions 会更新全站，同一事件在后续批次继续排除。关闭对应管理单可解除移除；选题仍在当前期的来源包里时会重新出现在页面。历史发行包保留发布时的内容。

卡片上的赞踩会打开站主的私有 GitHub 反馈表单。每日任务用 `scripts/feedback_rules.py` 读取已确认记录，更新下一期的主题核查顺序。关闭最新一条记录可撤销。

## GitHub 项目

GitHub 页签同时收录以仓库为主角的专题和提供同一作品上游仓库的游戏、AI 选题。专题沿用 1,000 Star 或近七天官方 Trending 的门槛，入选时至少 100 Star。各页签可交叉显示，首页按事件 ID 计数一次。同一作品有官网和仓库时，打开作者或仓库 README 指向的具体项目页，将其作为候选 `url`、`work_match.work_url` 和发帖正文末行的链接。已有稿件沿用旧仓库或模型卡链接时，在选题清单填 `official_website` 并核对 `work_match.work_url`，构建会更新正文末行和主来源。若官网尚未核实，可以继续使用上游仓库作为入口。添加关联仓库时在候选记录填写核实的 `github_repo` 或 `stars_url`。GitHub 专题兼属 AI 或游戏时填写 `github_domain` 为 `ai` 或 `game`。v6 将上游直链和采集时的 Star 数带入详情。普通参考资料、依赖库和 Pages 托管地址不足以证明作品归属。

## 选题和封面

运行 `python scripts/visual_review.py discover` 可取得游戏与 AI 的 X 热门搜索、GitHub 项目发布与实机搜索、官方 Trending 日榜和周榜，以及 @double_burger_2、@akella 的作品入口。打开作者原帖，在本地采集记录中保存发布时间、实际浏览量和观测时间。旧作可用来比较镜头、玩法呈现或技术新意。浏览量未知时留空。

`python scripts/visual_review.py sheet 原片.mp4 -o 联系表.jpg` 生成五个带时间码的画面，供编辑挑选。选中的帧可以位于其他时刻。核对原片与手机尺寸的封面后，在选稿中记录具体看点。例如，实看 2 秒、25 秒与 69 秒并选用 25 秒的镜头时，可填写：

```json
{
  "visual_review": {
    "kind": "gameplay",
    "hook": "皮卡开走后，沙丘还留着前后轮连续压出的两道车辙。",
    "frames": [2, 25, 69]
  }
}
```

`kind` 支持 `gameplay`、`artwork`、`tech_demo` 和 `ai_output`。原创作品和技术演示还需在 `proof` 中写下可在实际成片或操作里复核的变化。封面必须保留作品画幅与署名；实测读数、示意图可作核验记录。动效另在 `media.frame_seconds` 填选中的秒数。构建会核对代表帧与原片、拒绝纯色封面，并从同一候选观察提取原帖浏览量和时间。

v5 将作品排在沿用的技术笔记前，原帖实测浏览只为已通过质检的作品提供最多 3 分的排序权重。公开质量分继续使用原有证据评分。同日改版可传 `--previous-archive 当天已上线的selection.zip`；构建会用公开站点的发布指纹和原条目逐字段验证沿用内容，已移除的条目不参与沿用。旧版发行包仍可独立预览和校验。

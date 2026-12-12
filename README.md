# WeWe RSS 明歌版

订阅公众号，定时更新文章列表，通过 RSS 集中阅读。SQLite 用户还可以按日期保存文章，在任务页下载 Markdown 和 HTML 合集。

基于 [WeWe RSS](https://github.com/cooderl/wewe-rss) 的社区衍生版本，附自建微信读书中转。可交给 Codex、WorkBuddy 等工具协助部署；需要 Docker，不是双击安装包。

[下载当前源码](https://github.com/cheney77zhao-cmd/wewe-rss-mingge/archive/refs/heads/main.zip) · [正式版本](https://github.com/cheney77zhao-cmd/wewe-rss-mingge/releases/latest) · [更新记录](docs/CHANGELOG.md)

## 这版整理了什么

- 保留订阅、扫码登录、列表更新和 RSS。
- 自建登录与列表中转，登录凭据加密存入部署者自己的服务器。
- SQLite 会保存核验过的微信原文链接。阅读时优先使用已存链接，待解析文章会显示状态。
- 公众号页面支持按日期获取文章。遇到验证或限流，任务暂停并保留已保存的正文。
- SQLite 模式避免同步时同公众号相同标题、日期、封面的别名文章重复入库；不自动删除旧记录。
- 手机侧栏可收起，标题全宽、日期另行显示。
- 头像请求使用 no-referrer 策略。
- 区分登录过期、人工验证和限流，保留暂停保护。

## 全新安装

安装 Docker Engine/Desktop、Compose v2 后：

~~~sh
git clone https://github.com/cheney77zhao-cmd/wewe-rss-mingge.git
cd wewe-rss-mingge
python init_env.py
docker compose config --quiet
docker compose up -d --build
~~~

没有 Python 的容器配置生成方法见 [部署说明](docs/DEPLOY.md)。

本机打开 http://localhost:8088/dash ，使用生成的 .env 中 AUTH_CODE 登录。用自己的微信/微信读书扫码，通过一篇公众号文章链接添加订阅。

**已有 WeWe 请先看 [已有部署接入](docs/DEPLOY.md#已有部署)**，不要覆盖旧 Compose、数据库、数据卷或密钥。仅替换中转不会自动获得应用侧的链接、防重复和手机修复。

## 功能边界

| 环节 | 本版提供什么 |
| --- | --- |
| 扫码与会话 | 本人扫码、加密保存登录态、尝试续期，过期需重登 |
| 列表更新 | 标题、日期、封面、文章标识；受上游可读范围限制 |
| 原文链接 | 优先使用已核验的原文地址。遇到暂停，已保存的链接仍可打开 |
| RSS 全文 | 按需读取与缓存，不等于完整正文永久入库 |
| 正文归档 | SQLite 部署支持单个公众号按日期提取、暂停和打包。详情见[文章任务](docs/ARTICLE_TASKS.md) |
| 周度采集 | SQLite 镜像提供[分页和断点续采程序](docs/WEEKLY_COLLECTION.md)，须单独配置启动器 |
| AI 周报和分析 | 本版不包含，需自行接入工作流 |

清单、原文链接、已保存正文分别记录。列表有标题时，仍可能缺少链接或正文。请按下载包中的清单核对缺失项。遇到验证提示，请先在微信读书按页面要求处理，再确认是否继续。

## 交给 AI 部署

> 请先读 README、AGENTS.md 和 docs/DEPLOY.md。确认全新安装还是已有部署，不覆盖旧配置、不删除数据卷。生成独立密钥，让我本人扫码。分别验证服务健康、扫码登录、列表更新、原文跳转和重启保留。若使用 SQLite 文章任务，再用一个小范围任务核对正文、缺失清单和下载包。

[部署与回退](docs/DEPLOY.md) · [结构与接口](docs/ARCHITECTURE.md) · [验证边界](docs/VERIFICATION.md) · [变更](docs/CHANGELOG.md) · [许可与出处](THIRD_PARTY_NOTICES.md)

默认管理入口只绑定本机，中转不开放公网。仅处理有权访问和保存的内容，遵守平台限制；不公开分发采集全文。本项目未经全面安全审计。

## 按日期获取正文与任务下载

公众号页点击“获取文章”，选择日期（最长一年），在顶部“任务”查看进度。暂停或停止后，只要已有正文，就可以下载已保存的文章。图片保留链接。SQLite 部署与已有安装的接入说明见[文章任务](docs/ARTICLE_TASKS.md)。 按期分页、暂停续采及链接核验见[周度采集程序](docs/WEEKLY_COLLECTION.md)。

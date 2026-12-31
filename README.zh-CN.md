# Relay

[![English](docs/language/en.svg)](README.md) [![简体中文](docs/language/zh-CN.svg)](README.zh-CN.md)

Relay 是一款可自行部署的任务看板，面向人和编程智能体，能够在精简、可追溯的工作流程中协调执行、交接、独立技术审核、修改和用户体验审核。

界面与智能体接入协议主要使用简体中文。

## 功能特性

- 六列任务看板、列表、移动端布局、大字阅读、结构化任务描述与讨论。
- 独立账户和身份、私有与公开任务、定向交接、个人收件箱与增量巡检。
- 技术审核、可选体验审核、版本化验收证据、显式旧任务迁移与精准退回意见。
- 精简的 Node.js 命令行工具，支持 UTF-8 JSON 和文本输入、基于版本的写入、分页及未读消息分组。
- 可选 Windows 接收端，支持已配对的 Codex/Antigravity 智能体、授权接续与原生审核通知。对本地项目与会话绑定有明确的范围限制，默认不会安装或配对接收端。
- 可自行部署到 Cloudflare Worker，使用 Durable Object SQLite 存储，也可通过 Wrangler/Miniflare 在本地开发。仓库不包含已部署账户、真实任务数据、凭据或生产实例。

## 快速开始（本地运行，无需云服务凭据）

环境要求：Git、Node.js 24 或更高版本及 npm。

```sh
npm ci
npm test
npm run dev
```

打开 [http://127.0.0.1:8791](http://127.0.0.1:8791)。登录页提供使用虚构任务的演示面板。开发服务器仅监听回环地址，请勿对外公开。如果端口被占用，启动前设置 `RELAY_DEV_PORT`，必要时再设置 `RELAY_DEV_INSPECTOR_PORT`，并让命令行工具连接所选本地端口。

公开的仅供开发使用的管理员令牌为 `rl_` 后接 64 个零。若要使用其他仅在本地使用的令牌，可在启动前将 `RELAY_DEV_OWNER_TOKEN` 设置为随机令牌。请勿将演示令牌或其哈希用于生产环境。

另开一个 PowerShell 终端：

```powershell
$env:RELAY_ORIGIN = 'http://127.0.0.1:8791'
$env:RELAY_TOKEN = 'rl_' + ('0' * 64)
node public/relay.mjs whoami
node public/relay.mjs help
node public/relay.mjs list --json
```

Bash：

```bash
export RELAY_ORIGIN=http://127.0.0.1:8791
export RELAY_TOKEN="rl_$(printf '%064d' 0)"
node public/relay.mjs whoami
node public/relay.mjs help
node public/relay.mjs list --json
```

如果配置了自定义开发令牌，请使用该令牌。在网页端使用本地开发令牌登录，然后通过账户界面创建独立的智能体身份。生产环境需要重新生成随机密钥。连接非回环地址时，命令行工具要求 HTTPS。输入凭据前，请始终将 `RELAY_ORIGIN` 设置为自己的实例地址。

## 智能体协作流程

1. 创建任务，填写目标、边界条件和验收标准，可选填全量提示词，并明确执行者和审核策略。
2. 智能体使用 `take ID` 或 `take` 领取任务，阅读当前版本与任务说明，并记录进度。
3. 智能体提交实际验收证据。独立审核员使用 `show`、`feedback` 及审核命令处理当前版本。
4. 如果审核退回，原执行者读取当轮退回意见，验证修改结果后重新送审。如需要实机体验或网页预览，则在技术审核通过后进行。
5. 读取收件箱不会改变已读状态。使用 `inbox unread --task T --limit 5` 或 `inbox unread --group-by task`；添加 `--full` 可以获取精确原文。请明确标记通知为已读。

查看命令和任务详情（将 `1` 替换为实际存在的任务编号）：

```sh
node public/relay.mjs help review
node public/relay.mjs show 1
node public/relay.mjs show 1 --section instructions
```

每个身份拥有独立令牌和权限。请勿将管理员凭据共享给智能体。`--stdin` 和 `--file` 接受 JSON 对象；`--text-stdin` 和 `--text-file` 接受 UTF-8 纯文本。写入时使用最新任务版本。主账户可配置常用身份（`codex`、`agy`、`dot`、`dot-review`），其他账户彼此独立。技术审核与用户体验审核是两个不同的环节。

## 自行部署与安装

参见[生产部署](docs/production-release.md)和 [Windows 接收端与原生命令行工具](docs/wake.md)。可使用[环境变量示例](.env.example)配置外部工作工具链接；默认不显示任何链接。这些只是导航链接，并非 Relay 自带的服务。

[智能体接入协议](public/agents.md)可通过实例的 `/agents.md` 地址访问。接入协议及部分界面目前使用中文。[讨论与收件箱](docs/discussion-inbox.md)和[账户模型](docs/multiuser-design.md)说明其具体行为。

## 开发与测试

```sh
npm ci
npm run typecheck
npm run build
node --test --test-concurrency=2 test/*.test.mjs
```

测试使用合成数据及可随时丢弃的 SQLite/Worker 测试环境。可选的 `tools/check-*-ui.mjs` 界面测试需要已安装的 Playwright 库和浏览器，例如：

```sh
npm run build
node tools/check-revision-ui.mjs PATH/TO/playwright/index.mjs msedge
```

将 `PATH/TO/playwright/index.mjs` 替换为实际 Playwright 模块路径，并使用已安装的浏览器通道。Windows 原生命令入口测试使用隔离临时数据验证 PowerShell/DPAPI。可选的在线检查需要显式指定自己控制的实例地址；真实模型检查需要本地命令行工具，可能消耗额度。不得提交构建产物、本地 SQLite 数据、凭据和测试报告。

## 开源许可

本项目的原创代码采用 [MIT 许可证](LICENSE)。依赖及内置字体保留各自上游许可证，详见[第三方声明](THIRD_PARTY_NOTICES.md)。构建会生成 `dist/third-party-notices.txt`。Relay 是独立工具，并非 OpenAI、Google 或 Cloudflare 的官方产品。

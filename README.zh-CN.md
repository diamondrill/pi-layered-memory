# pi-layered-memory

[English](README.md) | 简体中文

在 Pi 中继续上次的工作。每轮对话只需带上核心记忆、专题目录和待处理的纠正。需要细节时，Pi 可以读取专题、搜索会话摘要，或回到原始消息核对当时的决定。

![分层记忆：每轮提供核心和专题目录，按需读取专题或核对原文](assets/preview.png)

多个 Pi 实例共享本地 SQLite 数据库和 Git 基准，无需额外的检索服务或向量库。后台先从闲置会话提取摘要，再将摘要整合到长期记忆中。

**模型与数据：** 记忆保存在本机。后台处理会把选取的会话内容或记忆材料发给相应模型，并消耗其额度。两个阶段默认继承当前 Pi 模型，也可以分别指定。

## 快速开始

需要 Pi（已在 1.10.0 和 1.11.0 上测试）、Node.js 22.19.0 或更高版本和 [Git](https://git-scm.com/downloads)。选择一种安装来源：

| 来源 | 安装 | 更新 |
|---|---|---|
| GitHub 主线 | `pi install git:github.com/diamondrill/pi-layered-memory` | `pi update git:github.com/diamondrill/pi-layered-memory` |
| [npm 正式版](https://www.npmjs.com/package/@diamondrill/pi-layered-memory) | `pi install npm:@diamondrill/pi-layered-memory` | `pi update npm:@diamondrill/pi-layered-memory` |

重启 Pi 或执行 `/reload`。用 `pi list` 检查来源。切换来源前，先用 `pi remove <原来源>` 解除原有注册。卸载会保留记忆数据。请勿与另一个插件 `npm:pi-memory` 同时启用。

首次进入交互式 Pi 会自动生成配置，保留你已有的设置。没有指定后台模型时，插件会用当前主模型处理近期会话，消耗该模型的额度。可在输入第一条消息前编辑配置。若启动时提示缺少 Git，安装 [Git](https://git-scm.com/downloads)，确认终端能运行 `git --version`，再 `/reload`。在此之前暂停后台模型请求，已有记忆仍可读取。

**试一下：** 告诉 Pi「请记住，以后导出样本清单用 TSV」，新开一个会话问「样本清单默认用什么格式？」。明确提出的变更笔记从下一轮起可用，普通对话需要满足下述后台处理条件。

## 配置

配置文件为 `<Pi agentDir>/pi-memory/config.jsonc`。两阶段分别指定 Pi 已注册的 `provider/model` 或虚拟模型。省略某个阶段的模型时，由认领该任务的 Pi 实例提供当前主模型。强度支持 low、medium、high，默认分别为 low 和 medium。若两阶段都未指定模型，交互式启动时会显示英文提醒。自动创建的配置以 null 表示继承，不包含密钥。以下是默认配置。只要 Pi 已经能正常对话，就不需要再指定模型。

```jsonc
{
  "minRateLimitRemainingPercent": 25,
  "modelOverrides": {},
  "extraction": { "model": null, "thinking": "low", "maxRolloutsPerStartup": 2 },
  "consolidation": { "model": null, "thinking": "medium" }
}
```

后台请求会把选中的材料发给相应模型，计入其用量。插件过滤系统注入、思考、图片、记忆工具回显和部分常见凭据格式；无法识别所有秘密。

`minRateLimitRemainingPercent` 设置预留比例，取 0–100 的整数，默认 25%。剩余额度恰好达到阈值时允许执行。设为 0 可关闭百分比保护；服务商明确拒绝请求（如 HTTP 402、429）时，本轮仍会停止向该模型发送后续请求。

例如，`"modelOverrides": { "openai-codex/gpt-6.3-astra": { "minRateLimitRemainingPercent": 10 } }` 将该模型的预留比例设为 10%，继承 Pi 当前模型时也生效。虚拟模型路由到的实际模型有单独设置时，优先使用实际模型的设置，其次使用虚拟模型的设置。未单独配置时继承全局值。

每轮调度按需查询官方 Codex OAuth、Anthropic OAuth 用量窗口和 DeepSeek 余额可用性。任一可见窗口低于阈值时暂停该模型。后台响应头只影响本轮，下次调度重新判断，忽略旧数据库的暂停记录。本地模型等没有额度信息，或查询失败且未收到明确拒绝时，按正常调度规则执行。不会把自定义端点的凭据转发到官方用量接口。

插件在本地 SQLite 中为每批提取和每次整合分别记录 Pi 返回的 Token 数，包括失败请求已知的用量。记录按选定的服务商和模型归类；使用虚拟模型时，记录配置的路由。推理 Token 已计入输出。用量记录不含费用和请求正文。

## 使用与恢复

- 持久化 TUI 会话启动或恢复后，仅在首次收到用户实际输入时进行常规检查。空启动、恢复、非交互任务及子 Agent 不触发常规调度。扫描当前配置的 `sessions/<项目>/*.jsonl` 顶层 UUID 文件，排除当前会话。每次扫描时登记最新版本。最近 10 个累计活跃日内更新的会话，闲置至少 6 小时后可提取。若提取期间会话恢复活动，仍持有任务的实例可以保存已读版本的摘要。新版本闲置满 6 小时后可再次提取。
- 普通主会话可用 `memory_read`、`memory_search`、`session_read`。默认搜索最近 30 个活跃日的摘要和全部专题，`all` 可扩大到 60 个活跃日。专题目录超出注入预算的部分仍可搜索。
- 用户明确要求记住、纠正或遗忘时，用 `memory_note` 追加变更。每条正文最多 1,000 UTF-8 字节，累计 4,000 字节可提前整合。已处理的笔记正文保留在 SQLite 中，只有待处理笔记会注入对话或提交整合。`memory_search` 不检索笔记表。遗忘会更新长期记忆，不擦除原始会话、保留期内的摘要或历史笔记。
- `extraction.maxRolloutsPerStartup`（1–128，默认 2）同时限制单次认领数量和全库有效提取租约数。优先提取最近更新的会话，排队任务占用名额，每个实例最多并发 8 个提取请求。提取租约为 1 小时，请求前刷新一次。
- 全库同时最多运行一次整合，整合租约为 1 小时，每 90 秒续租，失去所有权就取消执行并拒绝发布。两个阶段均沿用 Pi 的网络超时，不另设 30 分钟总时限。
- 整合成功后冷却 6 小时，失败不推进基准。整合失败通常等待 1 小时，不缩批、不隔离摘要。没有整合任务运行时，新摘要可解除失败等待，但不取消成功冷却。崩溃后租约到期才能接管，后续由合格输入触发。没有定时唤醒和任务状态命令。
- `pi-memory/state.sqlite` 是发布与任务状态的依据，`workspace/` 保存 Git 工作副本。完整备份和恢复前先退出共享该目录的所有实例，再复制整个 `pi-memory/` 目录，包括存在的 WAL 文件。不要直接编辑工作副本。

## 源码验证

执行 `npm ci --ignore-scripts` 后，在源码目录运行：

```sh
npm run typecheck
npm test
bash tests/package.sh
bash tests/install.sh
```

前两项验证类型和离线行为。另可执行 `npm run test:install`，使用本地临时 npm 注册表和空白 Pi 配置验证一行安装、加载和移除。第三项打包本地已安装的生产依赖，在空 npm 缓存下离线安装生产包，在隔离配置里运行 Pi SDK。第四项需要本机旧版 0.4.2 的目录（可用 `PI_TEST_LEGACY` 指定）和 Pi CLI（默认使用锁定的本地依赖，可用 `PI_TEST_CLI` 指定），在临时配置里验证切换、两个 CLI 进程和回滚。上述命令不调用付费模型。

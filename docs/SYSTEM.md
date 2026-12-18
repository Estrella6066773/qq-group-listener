# 系统说明：小龙虾的 QQ 群科学冲浪指南

正式名：**小龙虾的 QQ 群科学冲浪指南**（Smart QQ Group Listener for OpenClaw）。  
性质上是 OpenClaw 上的 QQ 群策略包引擎：按群加载策略包，决定唤醒／缓冲／侧效。

## 引擎 vs 策略包

| | 引擎（本仓库 `src/`） | 策略包（`packs/<id>/`） |
|---|---|---|
| 职责 | 入站适配、路由求值、缓冲、状态、执行动作、批决策门闩 | 声明「何时唤醒 / 缓冲 / 禁言 / 何时批决策」 |
| 改行为 | 改入口/工具代码需重启 Gateway | 改 YAML：**热重载**，无需重启 |
| 信任边界 | 运行在网关进程内 | 同属可信配置；AI 可通过 `qq_group_policy` 改写 |

引擎**不**内置成瘾品词表或禁言阈值；这些只存在于策略包。

## 泄流闸语义（产品定位）

本指南对应的运行时是 **泄流闸**，不是内容审查器：

| 管什么 | 不管什么 |
|---|---|
| **何时**唤醒即时模型 / 何时静默入缓冲 / 何时批决策 | agent **回复什么话题、说什么内容** |
| 旁路动作：关键词计数禁言、撤回命中消息 | 替模型决定能不能聊某话题 |

静默消息经 `before_dispatch` 返回 `{ handled: true }` **不会**进入 OpenClaw 会话历史。  
因此在真正唤醒时（`wake=true` 放行，或批决策 agent 启动），插件通过 `before_prompt_build` 的 `prependContext` 注入近期缓冲聊天记录，效果接近原生 QQ bot 把群记录交给模型。

策略包可选 `wakeContext`（默认开启）：

```yaml
wakeContext:
  enabled: true
  maxMessages: 100
  maxChars: 200000
```

即时回复读缓冲里先前的全部消息，上限一百条，图片、文件和链接一并在内。检定和喊名字的判断只看文字，这两类内容先换成标记；判断或随后的回复认为必须看时，才把对应消息的原文补进下一轮。

## 热重载

- `PackRegistry` 按 `pack.yaml` / 词表 / 提示词 / `groups.yaml` 的 **mtime** 失效缓存。
- AI 可用工具 `qq_group_policy`：`get` / `write_pack` / `apply_pack_edit` / `set_keywords_category` / `bind_group` / `unbind_group` / `reload`。
- 下一则群消息或下一次工具读取即用新规则。
- **插件 JS 代码**变更仍需 `openclaw gateway restart`。

## 入站路径

1. 群须 `requireMention: false`（always-on），否则非 @ 消息到不了 `before_dispatch`。
2. `Intake` 仅处理 `channel/channelId === qqbot` 的真实频道入站；从 `sessionKey` 解析群 OpenID 并**转大写**。Control UI / webchat 在群会话里打字（`channel=webchat`）一律放行，避免误吞操作员输入。
3. 查 `config/groups.yaml` 得到 PolicyPack（热读）；未绑定则放行（fail open）。
4. `PolicyRouter` 按 `route.order` 短路求值。
5. 若 `wake=false`：写入 `BufferStore`，刷新 `.batch.json` 门闩，返回 `{ handled: true }`。
6. 若有侧效（如禁言）：先执行再按 `wake` 决定放行或吞掉。

## 路由语义

每条命中的规则带一个行为：

| behavior | 做什么 |
|---|---|
| `execute` | 直接回复（`wake: true`）或直接做侧效（禁言、撤回）。不再问模型该不该做。 |
| `decide` | 不把本条交给即时会话。插件另开一轮嵌入式模型，只让它决定要不要回复或执行。 |
| （不写，且不唤醒、无侧效） | 只缓冲。 |

未写 `behavior` 时：`wake: true` 或带侧效视为执行。

- `mention`：通常 `behavior: execute` 且 `wake: true`，直接回复。
- `summon`：喊名字。`wake: false`，不进即时会话，由插件先判断要不要回。
- `keyword`：可 `behavior: execute` + `wake: false` + `countAndMaybeMute`。
- `chance`：闲聊概率路由。未命中不短路，继续后面的规则。
- `default`：通常只缓冲。

### 概率路由（`route.chance`）

只对已经落到这条规则的消息计数。命中率 = 时间台阶 + 消息台阶，封顶 `capPercent`。

- 距上次命中（从未命中则从第一次走到这里起算）短于 `minIntervalMinutes`：不掷骰子。
- 每 `stepMinutes` 分钟 +`stepPercent` 个百分点。
- 每 `messageStep` 条落到本规则的消息 +`messageStepPercent` 个百分点。
- 每 `rollEveryMessages` 条，或距上次掷骰子满 `rollEveryMinutes` 分钟，才掷一次。不是每条消息都掷。
- 未命中不重置累计，所以概率会继续升高。命中后清零，并开始最短间隔。
- 默认 `behavior: decide`。状态在数据目录的 `<群>.chance.json`。
- 同条消息内多词命中只记 **1** 次 HitWindow。

`route.chance` 仍可用，但当前示例包不再挂它。主动开口改走下面的门管道。

### 主动对话门（`proactive.pipelines`）

每条管道是一组**按顺序串联**的门。前面的门不过，后面的门不跑，因此 AI 门不会每条消息都叫模型。多条管道各自计次；同一条消息最多主动说一次。先开口的管道占用这一条，另一条若也到了概率门或 AI 门，就停在那一步，下一条再继续。

| 门 | 作用 |
|---|---|
| `count` | 次数门。累计 `every` 条才打开下一道门，然后重新计数 |
| `due` | 检定门。每条消息有 `1/every` 的概率放行；另有每分钟 `1/everyMinutes` 的概率（窗口里已有消息时）。未中就继续等，没有到点必中的兜底 |
| `chance` | 概率门。固定百分点，掷一次。未中则整条管道回到起点 |
| `ai` | AI 决策门。把当前窗口交给模型，按 `question` 判断过不过 |

本条若已经在即时回复、正在判断喊名字，或单独决策，次数照计，但概率门、AI 门和开口会推迟到下一条安静消息。没有新消息时，每分钟按小时概率再掷一次；连着未中也不会补一次。

通过之后插件单独叫一次模型，让它从窗口里**选一句**回复。这次判断最多看一百条，其中的图片、文件和链接换成标记。模型可以在 JSON 的 `readMessageIds` 里点名要看的消息，插件再用原文问一轮，写出最终回复；这一轮还可以再点名一次。选中的消息若仍在约 4.5 分钟内，发送时带上它的 `msg_id`，作为对那一句的回复。入站若还带 `msgIdx` / `message_scene.ext` 里的 `REFIDX_…`，会记到缓冲的 `quoteId`，并写入 `message_reference` 做引用气泡。回复或引用被拒时，退回一条不带关联的主动消息。

示例（两个包的默认配置）是一条 `check` 管道：平均约每 50 条、或平均约每小时，随机做一次检定，可能连着两次，也可能很久不中。检定标准是话题是否值得深入讨论；和世界观设计或文字创作有关则必须介入。

状态在数据目录的 `<群>.proactive.json`。AI 门在途超过 3 分钟仍无结果时，下一条消息可以重问。

### 匹配语法（`route.keyword.match`）

```yaml
match:
  combine: any   # any=任一规则；all=全部规则
  rules:
    - type: category
      categories: [betel, tobacco]
      exclude: [alcohol]   # 叠加 keywords.yaml 的 excludeCategories
      within: any
    - type: terms
      terms: [特殊口令]
    - type: regex
      pattern: "(尼古丁袋)"
```

- 词库在 `keywords.yaml` 的 `categories`（及顶层 `keywords`）；全局 `excludeCategories` 从扁平兜底词表中剔除。
- **无 `match` 块**：兼容旧行为，扁平合并非 exclude 分类后任一命中。
- 非法正则：该规则视为未命中，不拖垮整条消息。

## 静默自动化（禁言 / 撤回）

关键词命中可配置为 **不唤醒 agent**（`route.keyword.wake: false`），由插件在窗口内命中次数超过 `hitsBeforeMute` 后直接调用禁言 API；并可勾选 `recallHitMessage: true` 立即撤回该条消息。

流程：

1. 用户发消息 → 命中 keyword → `handled: true`（零模型调用）
2. 原消息若 `buffer: true` 写入 JSONL（`kind: message`）
3. 若 `recallHitMessage`：调用官方 `DELETE /v2/groups/{group_openid}/messages/{message_id}`；成功则追加 `kind: recall_event`
4. `countAndMaybeMute` 计数；达阈则 `MuteAction` 执行禁言
5. 禁言成功后再追加一条 `kind: mute_event` 系统记录（含时长、触发词），供批决策 agent 事后阅读
6. `@` / `mention` 仍可 `wake: true` 走即时路径

`addiction-mute` 默认即此模式（含撤回）。

撤回前提（官方文档）：

- 机器人须为**群管理员**才能撤回普通成员消息。
- 消息发送超过约 **2 分钟**不可撤回（错误码常见 `40064004`）。
- 失败只记日志，不拖垮禁言路径；`dryRun=true` 时只记日志与缓冲。

禁言阈值语义（`pack.mute`）：

- 滑动窗口内命中次数 **严格大于** `hitsBeforeMute` 才禁言（默认 3 → 第 4 次触发）。
- 当日已禁言次数 `>= dailyMuteThreshold` 时，改用延长时长（默认第 4 次起 10 分钟）。
- 「当天」按 `Asia/Shanghai` 自然日；跨日重置当日计数。
- `message_id` 幂等：同一消息不重复计数。
- 禁言由插件自动执行；成功事件写入缓冲，**不**为此唤醒即时 agent。

## 批决策触发（batchDecision.triggers）

cron **高频轮询**门闩（建议 `pollEveryMinutes: 1`），只有 `ready=true` 才唤醒模型：

| type | 含义 |
|---|---|
| `interval` | 距上次 `batch_ack` 超过 N 分钟（含从未决策） |
| `messageCount` | 游标后未处理消息 ≥ threshold |
| `idle` | 有待处理，且距最新缓冲消息空闲 ≥ N 分钟 |

- `combine: any`（默认）：任一满足即 ready
- `combine: all`：全部同时满足才 ready
- 落盘：`<data>/buffer/<GROUP>.batch.json`
- 工具：`batch_status` 查询并刷新；`batch_ack` 推进游标并记录 `lastDecisionAtMs`

## Control UI

侧栏「QQ冲浪指南」页（Feature Plugin 原生 UI）。需开启 Labs → Custom plugin UI。页面操作走 Feature session actions，**不**改全局 `tools.allow`。

**结构化编辑（无 YAML 文本框）**，按节即时写入 `apply_pack_edit`：

| 分区 | 能力 |
|---|---|
| 元信息 | description / version |
| 词表 | 分类新建/删除；单条关键词增删 |
| 匹配条件 | `combine` + category/terms/regex 规则增删排序 |
| 路由与禁言 | wake/buffer/onHit、recallHitMessage、mute 阈值 |
| 批决策 | combine / 触发器卡片增删 |
| 主动对话 | 管道与次数门 / 概率门 / AI 决策门的增删 |
| 群绑定 | 绑定 OpenID、解绑（左侧总览与本包列表均支持） |

磁盘仍落 `pack.yaml` / `keywords.yaml` / `groups.yaml`；工具侧仍可 `write_pack` 写整份 YAML。

## 激活注意

- `plugins.entries.qq-group-listener.hooks.allowConversationAccess: true`
- 允许工具：仅在 QQ 群配置 `channels.qqbot.groups.<OPENID>.tools.alsoAllow: ["qq_group_policy"]`；**不要**改全局 `tools.allow` / `tools.alsoAllow`
- 群 OpenID 配置键必须大写
- 首次安装或改插件代码后需重启 Gateway；此后改策略包 YAML 可热重载

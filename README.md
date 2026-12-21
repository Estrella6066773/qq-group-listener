# 小龙虾的 QQ 群科学冲浪指南

**Smart QQ Group Listener for DeepSeek Harness (DSH)**

本插件让艾丽卡（DSH 里的助手）在 QQ 群里更智能地互动，而不是下面两种极端：

| 极端 | 行为 |
|---|---|
| 每句话都回 | 几乎每条消息都唤醒模型 |
| 只在被 @ 时回 | 未 @ 则完全进不来 |

性质上，它是 DSH 上的 **QQ 群策略包引擎**：按群绑定可替换的策略包，用「泄流闸」决定何时唤醒该群已经绑定的 DSH 会话、何时只记账、何时旁路禁言/撤回；**不限制** agent 回复内容。唤醒时会把近期缓冲聊天记录注入该会话的 prompt。决策、主动对话和批决策都送进同一条 DSH 群会话，不另开独立模型请求。

## 你能做什么

- 给不同 QQ 群绑定不同策略包（例如「成瘾品禁言+撤回」或「只记账」）
- 在 DSH **设置 → QQ冲浪指南** 里改词表、路由、禁言和群绑定
- 通过 `packs/<id>/pack.yaml`、`keywords.yaml` 与 `config/groups.yaml` 管理同一套配置；改完按 mtime 热重载
- 让模型通过工具 `qq_group_policy` 读写策略包与群绑定

## 安装到 DSH

1. 构建 DSH 插件：

```bash
npm install
npm run build:dsh
```

2. 把插件作为 DSH 包装进 desktop profile：

```bash
npm run install:dsh -- --profile desktop
```

脚本会把本仓库联接到 `~/.dsh/profiles/desktop/node_modules/qq-group-listener`，并写入该 profile 的 `bundles`。仓库移动后重新运行本脚本即可。

3. 重启 DSH。设置页在「设置 → QQ冲浪指南」。DSH 的 QQ 渠道配置见 `~/.dsh/integrations/dsh-qq/config.json`。dsh-im 支持 QQ 独占文本收件时，插件会自动用 `consumeInbound` 接管绑定的 QQ 机器人，并用 `replyChecked` / 群目标主动消息发回；不支持时回退只读轮询 `~/.dsh/integrations/dsh-im/group-history.sqlite`。插件工作数据落在 `~/.dsh/integrations/qq-group-listener`。

## 绑定群与策略包

可在设置页绑定，也可编辑 `config/groups.yaml`：群 OpenID（必须大写）→ 策略包 id。

```yaml
groups:
  C3E939C7B5642D6C67C990CFB945967E: addiction-mute
```

内置示例策略包：

| 策略包 | 行为 |
|---|---|
| `addiction-mute` | 命中词表静默入缓冲、可自动撤回并按频次禁言；被 @ 立即唤醒该群的 DSH 会话 |
| `silent-buffer` | 只记账，不唤醒、不禁言、不撤回 |

未出现在 `groups.yaml` 中的群：插件不介入，消息照常放行。

改 `groups.yaml` 或策略包 YAML 后会按文件修改时间自动生效；改插件代码后需要重新 `npm run build:dsh` 并重启 DSH。

## 日常行为（以 addiction-mute 为例）

| 消息情况 | 结果 |
|---|---|
| 有人 @ 机器人 | 独占模式下插件把消息送进该群的 DSH 会话并回复；回退轮询模式时由 dsh-im 处理；插件注入近期缓冲 |
| 有人回复机器人但没有 @ | 只写入插件缓冲，不进入即时会话 |
| 命中策略包词表 | 默认不唤醒；可撤回该条；滑动窗口内命中次数超过阈值则禁言 |
| 其他普通群聊 | 不唤醒，写入缓冲，供之后批决策 |

喊名字、主动开口和批决策会把判断送进该群已绑定的 DSH 会话；会话给出要发的话后，由插件发回 QQ 群。该群还没有 DSH 会话时，插件不会另开独立模型。

### 入站模式（`inboundMode`）

- `auto`（默认）：dsh-im 提供 `dshIm.inboundVersion=1` 且目标 QQ 机器人声明 `exclusive-text-consumer` 与 `reply-text-checked` 时，插件调用 `consumeInbound` 接管入站，回复优先走 `replyChecked` 的原消息路由，超出被动窗口或没有路由时走 `send` 的群目标草稿。此时 dsh-im 的原生会话桥接、私信和斜杠命令不再运行；事件 v1 只含文本，不含附件。
- `history`：强制保留原先的群历史只读轮询，@ 消息继续由 dsh-im 原生桥接处理。

### 定时触发都在 DSH 插件内

| 定时器 | 默认周期 | 做什么 |
|---|---|---|
| 群历史轮询（`pollIntervalMs`，回退模式） | 1 秒 | 读取 `group-history.sqlite` 新增的 QQ 群消息，交给 Intake 做策略路由、缓冲、禁言和撤回；独占收件接管后停止轮询 |
| 巡检（`sweepIntervalMs`） | 60 秒 | ① 驱动主动对话管道；② 批决策门闩就绪时，把缓冲交给该群的 DSH 会话，并推进游标 |

## 开发与深入文档

```bash
npm install
npm test
npm run build:dsh
```

| 文档 | 内容 |
|---|---|
| [CONTEXT.md](CONTEXT.md) | 领域词表 |
| [docs/SYSTEM.md](docs/SYSTEM.md) | 引擎与策略包语义 |
| [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) | 验收清单 |

/**
 * DSH 凭证与 QQ 平台动作路由。
 * 联动：读取 dsh-qq 的 config.json（appId + secretRef），经 DSH credentials 解析密钥，
 * 再按群所属 appId 复用 MuteAction / RecallAction / ReplyAction 的 token 缓存。
 * 注意：密钥只存在内存里，绝不写日志；没有明文密钥时抛出明确错误。
 */

import fs from "node:fs";
import { MuteAction, type QqbotCredentials } from "../actions/mute.js";
import { RecallAction } from "../actions/recall.js";
import { ReplyAction, type GroupReply } from "../actions/reply.js";
import type { StateStore } from "../store/state.js";
import type { MutePolicy } from "../types.js";

export type QqActionLogger = {
  debug?: (msg: string) => void;
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  error?: (msg: string) => void;
};

export type SecretResolver = (ref: string) => Promise<string | undefined>;

type BotEntry = {
  botId?: string;
  appId: string;
  secretRef?: string;
  clientSecret?: string;
};

export type QqActionRouterOptions = {
  configPath: string;
  explicitAppId?: string;
  resolveSecret?: SecretResolver;
  logger?: QqActionLogger;
  dryRun?: boolean;
};

export class QqActionRouter {
  private bots = new Map<string, BotEntry>();
  private secrets = new Map<string, string>();
  private groupApps = new Map<string, string>();
  private groupBots = new Map<string, string>();
  private muteActions = new Map<string, MuteAction>();
  private recallActions = new Map<string, RecallAction>();
  private replyActions = new Map<string, ReplyAction>();
  private defaultAppId = "";
  private configMtime = 0;
  private loaded = false;
  private refreshing: Promise<void> | undefined;

  constructor(private readonly opts: QqActionRouterOptions) {}

  get logger(): QqActionLogger {
    return this.opts.logger ?? {};
  }

  /** 初始化：读取 dsh-qq 配置并解析密钥。 */
  async init(): Promise<void> {
    if (!this.loaded) this.reloadConfig(true);
    await this.resolveMissingSecrets();
  }

  /** 解析某个群的入站消息平台范围（形如 app:1905647565），记下该群使用的 appId。 */
  noteGroupScope(groupOpenId: string, platformScope: string): void {
    const group = groupOpenId.trim().toUpperCase();
    const match = /^app:(\d+)$/.exec(platformScope.trim());
    if (!group || !match?.[1]) return;
    this.groupApps.set(group, match[1]);
  }

  /**
   * dsh-im 独占收件事带 botId 而不是 platformScope。
   * 记下群使用的 botId，并从配置里反查对应 appId，供禁言/撤回/主动消息的密钥选择使用。
   */
  noteGroupBot(groupOpenId: string, botId: string): void {
    const group = groupOpenId.trim().toUpperCase();
    const bot = botId.trim();
    if (!group || !bot) return;
    this.groupBots.set(group, bot);
    if (!this.loaded) this.reloadConfig(false);
    for (const entry of this.bots.values()) {
      if (entry.botId === bot) {
        this.groupApps.set(group, entry.appId);
        break;
      }
    }
  }

  /** 按 appId 找到 dsh-qq 配置里的 botId；找不到时返回空字符串。 */
  botIdForAppId(appId: string): string {
    if (!this.loaded) this.reloadConfig(false);
    const id = appId.trim();
    if (!id) return "";
    const entry = this.bots.get(id);
    if (entry?.botId) return entry.botId;
    for (const bot of this.bots.values()) {
      if (bot.appId === id && bot.botId) return bot.botId;
    }
    return "";
  }

  /** 某个群对应的 botId；优先取独占收件事记录，其次退回配置解析。 */
  botIdForGroup(groupOpenId: string): string {
    if (!this.loaded) this.reloadConfig(false);
    const group = groupOpenId.trim().toUpperCase();
    const known = this.groupBots.get(group);
    if (known) return known;
    const byApp = this.botIdForAppId(this.appIdForGroup(group));
    if (byApp) return byApp;
    const entries = [...this.bots.values()].filter((bot) => bot.botId);
    return entries.length === 1 ? entries[0]!.botId ?? "" : "";
  }

  /** 群对应的 appId；未记录时退回显式配置或第一个机器人。 */
  appIdForGroup(groupOpenId: string): string {
    if (!this.loaded) this.reloadConfig(false);
    const group = groupOpenId.trim().toUpperCase();
    const scoped = this.groupApps.get(group);
    if (scoped) return scoped;
    if (this.opts.explicitAppId) return this.opts.explicitAppId;
    if (this.defaultAppId) return this.defaultAppId;
    return [...this.bots.keys()][0] ?? "";
  }

  async maybeMute(args: {
    groupOpenId: string;
    memberOpenId: string;
    hitCount: number;
    policy: MutePolicy;
    state: StateStore;
  }): Promise<
    | { muted: false }
    | { muted: true; seconds: number; extended: boolean; priorMutes: number }
  > {
    await this.ensureReady();
    const appId = this.appIdForGroup(args.groupOpenId);
    return this.muteFor(appId).maybeMute(args);
  }

  async recallMessage(
    groupOpenId: string,
    messageId: string,
  ): Promise<{ recalled: boolean; reason?: string }> {
    await this.ensureReady();
    const appId = this.appIdForGroup(groupOpenId);
    return this.recallFor(appId).recallMessage(groupOpenId, messageId);
  }

  async sendGroupMessage(input: Parameters<GroupReply["sendGroupMessage"]>[0]): Promise<{
    sent: boolean;
    quoted: boolean;
    reason?: string;
  }> {
    await this.ensureReady();
    const appId = this.appIdForGroup(input.groupOpenId);
    return this.replyFor(appId).sendGroupMessage(input);
  }

  private async ensureReady(): Promise<void> {
    this.reloadConfig(false);
    if (!this.loaded) this.reloadConfig(true);
    await this.refreshSecretsIfNeeded();
  }

  private reloadConfig(force: boolean): void {
    let mtime = 0;
    try {
      mtime = fs.existsSync(this.opts.configPath) ? fs.statSync(this.opts.configPath).mtimeMs : 0;
    } catch {
      mtime = 0;
    }
    if (!force && this.loaded && mtime === this.configMtime) return;
    this.configMtime = mtime;

    const next = new Map<string, BotEntry>();
    try {
      if (mtime > 0) {
        const raw = JSON.parse(fs.readFileSync(this.opts.configPath, "utf8")) as {
          bots?: Array<{ botId?: string; appId?: string; secretRef?: string; clientSecret?: string }>;
        };
        for (const bot of raw.bots ?? []) {
          const appId = String(bot?.appId ?? "").trim();
          if (!appId) continue;
          next.set(appId, {
            appId,
            ...(bot.botId ? { botId: String(bot.botId) } : {}),
            ...(bot.secretRef ? { secretRef: String(bot.secretRef) } : {}),
            ...(typeof bot.clientSecret === "string" ? { clientSecret: bot.clientSecret } : {}),
          });
        }
      }
    } catch (err) {
      this.logger.warn?.(
        `qq-group-listener: 读取 QQ 配置失败 ${this.opts.configPath}: ${err instanceof Error ? err.message : err}`,
      );
    }
    if (this.opts.explicitAppId && !next.has(this.opts.explicitAppId)) {
      next.set(this.opts.explicitAppId, { appId: this.opts.explicitAppId });
    }
    this.bots = next;
    this.defaultAppId =
      this.opts.explicitAppId && next.has(this.opts.explicitAppId)
        ? this.opts.explicitAppId
        : ([...next.keys()][0] ?? this.opts.explicitAppId ?? "");
    this.loaded = true;
  }

  private async refreshSecretsIfNeeded(): Promise<void> {
    if (this.refreshing) {
      await this.refreshing;
      return;
    }
    this.refreshing = this.resolveMissingSecrets().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  private async resolveMissingSecrets(): Promise<void> {
    const resolver = this.opts.resolveSecret;
    if (!resolver) return;
    for (const bot of this.bots.values()) {
      if (this.secrets.has(bot.appId)) continue;
      if (bot.clientSecret) {
        this.secrets.set(bot.appId, bot.clientSecret);
        continue;
      }
      if (!bot.secretRef) continue;
      try {
        const value = await resolver(bot.secretRef);
        if (typeof value === "string" && value.trim()) {
          this.secrets.set(bot.appId, value.trim());
        } else {
          this.logger.warn?.(
            `qq-group-listener: QQ 机器人 ${bot.appId} 的密钥引用 ${bot.secretRef} 未解析出内容`,
          );
        }
      } catch (err) {
        this.logger.warn?.(
          `qq-group-listener: 解析 QQ 机器人 ${bot.appId} 密钥失败: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  private credentialsFor(appId: string): QqbotCredentials {
    return {
      appId,
      clientSecret: this.secrets.get(appId),
    };
  }

  private muteFor(appId: string): MuteAction {
    let action = this.muteActions.get(appId);
    if (!action) {
      action = new MuteAction(
        () => this.credentialsFor(appId),
        this.logger,
        Boolean(this.opts.dryRun),
      );
      this.muteActions.set(appId, action);
    }
    return action;
  }

  private recallFor(appId: string): RecallAction {
    let action = this.recallActions.get(appId);
    if (!action) {
      const mute = this.muteFor(appId);
      action = new RecallAction(mute, this.logger, Boolean(this.opts.dryRun));
      this.recallActions.set(appId, action);
    }
    return action;
  }

  private replyFor(appId: string): ReplyAction {
    let action = this.replyActions.get(appId);
    if (!action) {
      const mute = this.muteFor(appId);
      action = new ReplyAction(mute, this.logger, Boolean(this.opts.dryRun));
      this.replyActions.set(appId, action);
    }
    return action;
  }
}

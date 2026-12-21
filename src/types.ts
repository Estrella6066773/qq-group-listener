/**
 * 冲浪指南（策略包引擎）的共享类型。
 * 联动：load.ts 解析 YAML → PolicyPack；router / match-policy 求值；
 * PackEditor + DSH 设置页经 PackEdit / PackView 读写；Intake / Actions 消费路由结果。
 *
 * 注意：扁平 keywords 已扣全局 excludeCategories；有 match 时以 AST 为准。
 */

/** 入站消息（已由 Intake 归一化）。 */
export type InboundMessage = {
  messageId: string;
  groupOpenId: string;
  memberOpenId: string;
  /** 发送者群昵称；来自 dsh-im 独占事件 actor.name 或群历史 sender_name。 */
  memberName?: string;
  text: string;
  mentioned: boolean;
  timestampMs: number;
  raw?: unknown;
};

export type RouteRuleKind = "mention" | "summon" | "keyword" | "chance" | "default";

/**
 * 命中一条路由之后做什么。
 * execute：直接回复或直接做侧效，不再问模型该不该做。
 * decide：单独叫醒一次模型，只让它决定要不要回复或执行。
 */
export type RouteBehavior = "execute" | "decide";

/** 多条匹配规则如何合并。 */
export type MatchCombine = "any" | "all";

/** 单条规则内部：任一词 / 每类至少一词。 */
export type MatchWithin = "any" | "all";

/**
 * 关键词匹配规则（落盘于 route.keyword.match.rules）。
 * 联动：evaluateMatchPolicy 求值；DSH 设置页 / PackEditor 结构化编辑。
 */
export type MatchRule =
  | {
      type: "category";
      categories: string[];
      /** 从本规则词表中剔除这些分类（叠加 keywords.yaml 的全局 excludeCategories）。 */
      exclude?: string[];
      within?: MatchWithin;
    }
  | {
      type: "terms";
      terms: string[];
      within?: MatchWithin;
    }
  | {
      type: "regex";
      pattern: string;
    };

export type MatchPolicy = {
  combine: MatchCombine;
  rules: MatchRule[];
};

/** keywords.yaml 的结构化形态（UI / 编辑器读写）。 */
export type KeywordsFileData = {
  version?: string;
  categories: Record<string, string[]>;
  /** 未归类词条。 */
  keywords: string[];
  excludeCategories: string[];
};

export type RouteRule = {
  wake: boolean;
  buffer: boolean;
  /**
   * 缺省时：wake=true 视为 execute（直接回复）；
   * 只有侧效、不唤醒时也视为 execute；两者都没有则只缓冲。
   */
  behavior?: RouteBehavior;
  keywordsRef?: string;
  onHit?: "countAndMaybeMute" | "none";
  /**
   * 命中本规则时是否立即撤回该条群消息（官方 DELETE，须管理员且通常 <2 分钟）。
   * 可与 countAndMaybeMute 同时开启：先撤消息，再按 mute 阈值计数/禁言。
   */
  recallHitMessage?: boolean;
  /** 可组合匹配；缺省时扁平合并全部词条（兼容旧 pack）。 */
  match?: MatchPolicy;
};

export type MutePolicy = {
  timezone: string;
  windowMinutes: number;
  /** Mute when hits in window strictly exceed this (default 3 => 4th hit). */
  hitsBeforeMute: number;
  muteSeconds: number;
  /** Extend duration once mutes today reach this count (default 3 => 4th mute). */
  dailyMuteThreshold: number;
  extendedMuteSeconds: number;
};

/** 批决策触发器：任一/全部满足即可进入决策（由 combine 决定）。 */
export type BatchTrigger =
  | {
      /** 距上次决策超过 N 分钟（含从未决策）。 */
      type: "interval";
      everyMinutes: number;
    }
  | {
      /** 游标后未处理消息条数达到阈值。 */
      type: "messageCount";
      threshold: number;
    }
  | {
      /** 有待处理消息，且距最新缓冲消息空闲 N 分钟（适合「聊完再总结」）。 */
      type: "idle";
      idleMinutes: number;
    };

/**
 * 概率路由：越久没触发、积累的消息越多，命中率越高。
 * 未到最短间隔不掷骰子。掷骰子有自己的节流，不是每条消息都掷。
 * 命中后按 behavior 走执行或决策；未命中则继续后面的路由。
 */
export type ChancePolicy = {
  /** 默认 decide：命中后单独叫模型决定要不要开口，而不是直接回复。 */
  behavior?: RouteBehavior;
  /** 默认 true。 */
  buffer?: boolean;
  /** 距上次命中（或首次见到闲聊）短于此时长则不掷骰子。默认 30。 */
  minIntervalMinutes?: number;
  /** 每过这么多分钟，命中率增加 stepPercent。默认 10。 */
  stepMinutes?: number;
  /** 每个时间台阶增加的百分点。默认 5。 */
  stepPercent?: number;
  /** 每积累这么多条落到本规则的消息，命中率再加 messageStepPercent。默认 30。 */
  messageStep?: number;
  /** 每个消息台阶增加的百分点。默认 5。 */
  messageStepPercent?: number;
  /** 命中率上限（百分点）。默认 25。 */
  capPercent?: number;
  /** 至少积累这么多条才允许再掷一次。默认 10。与 rollEveryMinutes 满足其一即可。 */
  rollEveryMessages?: number;
  /** 距上次掷骰子超过这么多分钟，下一条消息可以再掷。默认 10。 */
  rollEveryMinutes?: number;
};

/** 概率路由的持久状态，按群一份。 */
export type ChanceState = {
  /** 第一次走到概率路由的时间。从未命中时，最短间隔从这里起算。 */
  startedAtMs: number;
  /** 上次命中并触发执行或决策的时间。0 表示还没有命中过。 */
  lastTriggerAtMs: number;
  /** 上次真正掷骰子的时间。0 表示还没掷过。 */
  lastRollAtMs: number;
  messagesSinceRoll: number;
  messagesSinceTrigger: number;
};

/**
 * 主动对话的一道门。管道里按书写顺序串联：前面不过，后面不跑。
 * count：次数门。due：按平均间隔随机检定，没有到点必中的兜底。chance：固定概率门。ai：把这一窗口交给模型判断。
 */
export type GateStep =
  | { type: "count"; every: number }
  | { type: "due"; every: number; everyMinutes: number }
  | { type: "chance"; percent: number }
  | { type: "ai"; question: string };

/** 一条主动对话管道。多条管道各自计次，同一条消息最多开口一次。 */
export type GatePipeline = {
  id: string;
  steps: GateStep[];
};

export type ProactivePolicy = {
  pipelines: GatePipeline[];
};

/** 单条管道的游标。step 指向下一道还没通过的门。windowStartedMs 是这一轮检定窗口的起点。 */
export type PipelineCursor = {
  seen: number;
  step: number;
  awaitingAi: boolean;
  awaitingSinceMs: number;
  windowStartedMs: number;
};

/** 主动对话门的持久状态，按群一份。 */
export type ProactiveState = {
  lastMessageId: string;
  pipelines: Record<string, PipelineCursor>;
};

export type BatchDecisionPolicy = {
  /**
   * @deprecated 请用 triggers[{type:interval}]；保留以兼容旧 pack。
   */
  intervalMinutes?: number;
  promptFile: string;
  /**
   * OpenClaw cron 曾用此前缀把批决策投递到 `qqbot:group:…` 会话。
   * DSH 批决策由插件巡检直接送进该群已绑定会话，此字段只兼容旧策略包，运行时不读取。
   */
  deliveryChannelPrefix?: string;
  /** 批决策巡检周期（分钟，旧版给 cron 用）；DSH 适配层读它限制同一群最短轮询间隔，实际是否决策看 triggers。默认 1。 */
  pollEveryMinutes?: number;
  /** any=任一触发；all=全部同时满足。默认 any。 */
  combine?: "any" | "all";
  triggers?: BatchTrigger[];
};

/** 落盘批决策门闩，供插件巡检与 qq_group_policy 工具读取。 */
export type BatchStatusFile = {
  groupOpenId: string;
  packId: string;
  ready: boolean;
  reasons: string[];
  pendingCount: number;
  lastMessageAtMs: number;
  lastDecisionAtMs: number;
  updatedAtMs: number;
  combine: "any" | "all";
};

export type PolicyPack = {
  id: string;
  version: string;
  description?: string;
  route: {
    order: RouteRuleKind[];
    mention?: RouteRule;
    /** 喊名字即唤醒（无需 @）：按规则内 match 命中正文即 wake，不计数、不禁言。 */
    summon?: RouteRule;
    keyword?: RouteRule;
    /** 闲聊上的概率触发。未命中不短路，继续 default。 */
    chance?: ChancePolicy;
    default: RouteRule;
  };
  mute?: MutePolicy;
  batchDecision?: BatchDecisionPolicy;
  /**
   * 主动对话：次数门、概率门、AI 决策门可按管道串联。
   * 与 route.chance（越等越高的闲聊概率）不是同一条路径。
   */
  proactive?: ProactivePolicy;
  /**
   * 唤醒时注入近期缓冲聊天记录（泄流闸：只控时机，不限内容）。
   * 缺省：enabled=true, maxMessages=100, maxChars=200000。
   */
  wakeContext?: {
    enabled?: boolean;
    maxMessages?: number;
    maxChars?: number;
  };
  /**
   * 扁平词表（兼容缓存 / 旧逻辑）。
   * 已排除 keywords.yaml 的 excludeCategories；无 match 时 router 直接用此列表。
   */
  keywords: string[];
  /** 分类词表（含被全局 exclude 的分类，供 UI 与 category 规则引用）。 */
  categories: Record<string, string[]>;
  /** keywords.yaml 顶层未归类词。 */
  looseKeywords: string[];
  /** keywords.yaml 的 excludeCategories。 */
  excludeCategories: string[];
  packDir: string;
};

/** DSH 设置页 / get_pack 返回的结构化视图。 */
export type PackView = {
  packId: string;
  version: string;
  description: string;
  keywordCount: number;
  categories: Record<string, string[]>;
  looseKeywords: string[];
  excludeCategories: string[];
  match: MatchPolicy | null;
  route: PolicyPack["route"];
  mute: MutePolicy | null;
  batchDecision: BatchDecisionPolicy | null;
  proactive: ProactivePolicy | null;
  /** 绑定到本包的群 OpenID 列表。 */
  boundGroups: string[];
  /** 兼容工具：完整 pack.yaml 文本。 */
  yamlText: string;
};

/** PackEditor.applyEdit 的判别联合。 */
export type PackEdit =
  | { op: "set_meta"; description?: string; version?: string }
  | { op: "set_keywords_category"; category: string; keywords: string[] }
  | { op: "add_keyword"; category: string; term: string }
  | { op: "remove_keyword"; category: string; term: string }
  | { op: "delete_category"; category: string }
  | { op: "set_exclude_categories"; excludeCategories: string[] }
  | { op: "set_match"; match: MatchPolicy | null }
  | {
      op: "set_route_mute";
      route?: Partial<{
        order: RouteRuleKind[];
        mention: RouteRule | null;
        summon: RouteRule | null;
        keyword: RouteRule | null;
        default: RouteRule;
      }>;
      mute?: MutePolicy | null;
    }
  | { op: "set_batch"; batchDecision: BatchDecisionPolicy | null }
  | { op: "set_proactive"; proactive: ProactivePolicy | null };

export type PendingAction =
  | {
      type: "countAndMaybeMute";
      matchedKeywords: string[];
    }
  | {
      type: "recallMessage";
      matchedKeywords: string[];
    };

export type RouteDecision = {
  packId: string;
  matchedRule: RouteRuleKind;
  /**
   * execute：直接回复或直接做侧效。
   * decide：不把本条交给即时会话，另开一次模型决策。
   * observe：只缓冲，既不执行也不决策。
   */
  behavior: RouteBehavior | "observe";
  wake: boolean;
  buffer: boolean;
  matchedKeywords: string[];
  actions: PendingAction[];
  /** 本次走到概率路由后的新状态；未走到则没有。 */
  chanceState?: ChanceState;
  chance?: {
    rolled: boolean;
    hit: boolean;
    /** 0–100 的百分点。 */
    percent: number;
    reason: string;
  };
};

export type GroupsConfig = {
  /** Uppercase group OpenID → pack id */
  groups: Record<string, string>;
};

export type PluginEngineConfig = {
  bufferDir: string;
  stateDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
};

export type BufferRecord = {
  messageId: string;
  groupOpenId: string;
  memberOpenId: string;
  /** 发送者群昵称；供唤醒上下文和决策摘要把 OpenID 显示成可分辨的成员。 */
  memberName?: string;
  text: string;
  mentioned: boolean;
  timestampMs: number;
  packId: string;
  matchedRule: RouteRuleKind;
  /**
   * message=普通群消息（默认）；mute_event=插件自动禁言后写入的系统记录，
   * recall_event=插件自动撤回后写入的系统记录。批决策应知悉且勿重复操作。
   */
  kind?: "message" | "mute_event" | "recall_event";
  /**
   * 引用回复用的 msg_idx（形如 REFIDX_…）。
   * OpenClaw 来自入站 message_scene.ext，不是 messageId。
   * dsh-im 的 QQ 群历史不保存这个索引；没有时只能在约 4.5 分钟内用 messageId 做被动回复。
   */
  quoteId?: string;
  mute?: {
    seconds: number;
    keywords: string[];
    hitCount: number;
    extended: boolean;
  };
  recall?: {
    sourceMessageId: string;
    keywords: string[];
  };
};

export type HitStateFile = {
  keywordsVersion?: string;
  /** messageId → true once counted */
  seenMessageIds: Record<string, true>;
  hitWindow: Record<string, number[]>;
  muteCountToday: {
    date: string;
    byMember: Record<string, number>;
  };
};

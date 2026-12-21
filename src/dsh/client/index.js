/**
 * DSH 设置页客户端：在「设置」里注册「QQ冲浪指南」。
 * 联动：通过 ctx.connection.rpc.call 访问 /api/qq-group-listener；改完策略包后引擎按 mtime 热重载。
 * 注意：页面不直接读写仓库文件；必须走 DSH 连接层，裸 fetch 过不了宿主鉴权。
 * 注意：策略包 description 是 YAML 说明长文，设置页只展示首行摘要，完整正文放在折叠区，避免把 pack.yaml 整段铺到界面上。
 */

import * as React from "react";

export const name = "qq-group-listener-settings";
export const inject = ["slots", "connection"];

const RPC_ENDPOINT = "qq-group-listener";
const STYLE_ID = "qq-group-listener-settings-style";

const CSS = `
.qgl-page{--qgl-blue:var(--dsw-alias-state-business-primary,#3370ff);width:100%;max-width:1080px;padding:2px 0 30px;color:var(--dsw-alias-label-primary,#1f2329);box-sizing:border-box}
.qgl-page *,.qgl-page *::before,.qgl-page *::after{box-sizing:border-box}
.qgl-page h1,.qgl-page h2,.qgl-page h3,.qgl-page p{margin:0}
.qgl-title{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin:0 0 18px}
.qgl-brand{min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:2px}
.qgl-brandHeading{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.qgl-brandName{color:var(--dsw-alias-label-primary,#1f2329);font-size:20px;line-height:24px;font-weight:800}
.qgl-brandVersion{color:var(--dsw-alias-label-tertiary,#8f959e);font:500 10px/16px ui-monospace,SFMono-Regular,Menlo,monospace}
.qgl-sub,.qgl-hint,.qgl-muted,.qgl-empty{color:var(--dsw-alias-label-secondary,#646a73);font-size:12px;line-height:18px}
.qgl-titleActions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.qgl-btn,.qgl-btnGhost{min-height:30px;display:inline-flex;align-items:center;justify-content:center;padding:5px 10px;border-radius:8px;font:inherit;font-size:12px;line-height:18px;font-weight:560;cursor:pointer}
.qgl-btn{border:1px solid var(--qgl-blue);color:#fff;background:var(--qgl-blue)}
.qgl-btn:hover:not(:disabled){filter:brightness(.96)}
.qgl-btnGhost{border:1px solid var(--dsw-alias-border-l2,#dfe1e5);color:var(--dsw-alias-label-secondary,#646a73);background:var(--dsw-alias-bg-layer-1,#fff)}
.qgl-btnGhost:hover:not(:disabled){color:var(--dsw-alias-label-primary,#1f2329);background:var(--dsw-alias-interactive-bg-hover,#f7f8fa)}
.qgl-btn:disabled,.qgl-btnGhost:disabled{opacity:.55;cursor:default}
.qgl-btn:focus-visible,.qgl-btnGhost:focus-visible,.qgl-pack:focus-visible,.qgl-chip:focus-visible,.qgl-field input:focus-visible,.qgl-row input:focus-visible{outline:2px solid var(--qgl-blue);outline-offset:2px}
.qgl-meta{margin:0 0 16px;color:var(--dsw-alias-label-secondary,#646a73);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.qgl-layout{display:grid;grid-template-columns:188px 1px minmax(0,1fr);gap:20px;align-items:start}
.qgl-rail{display:grid;align-content:start;gap:8px}
.qgl-railLabel{padding:0 4px;color:var(--dsw-alias-label-tertiary,#8f959e);font-size:11px;line-height:16px;font-weight:600}
.qgl-pack{width:100%;min-height:48px;display:grid;gap:2px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l2,#eef0f3);border-radius:14px;color:inherit;background:var(--dsw-alias-bg-layer-3,#fff);font:inherit;text-align:left;cursor:pointer}
.qgl-pack:hover{border-color:color-mix(in srgb,var(--qgl-blue) 25%,var(--dsw-alias-border-l2,#eef0f3));background:color-mix(in srgb,var(--qgl-blue) 2%,var(--dsw-alias-bg-layer-3,#fff))}
.qgl-pack[aria-selected="true"]{border-color:color-mix(in srgb,var(--qgl-blue) 43%,var(--dsw-alias-border-l2,#dfe1e5));color:var(--qgl-blue);background:color-mix(in srgb,var(--qgl-blue) 12%,var(--dsw-alias-bg-layer-3,#fff))}
.qgl-pack strong{overflow:hidden;font-size:14px;line-height:20px;font-weight:680;text-overflow:ellipsis;white-space:nowrap}
.qgl-pack span{overflow:hidden;color:var(--dsw-alias-label-tertiary,#8f959e);font-size:11px;line-height:16px;text-overflow:ellipsis;white-space:nowrap}
.qgl-divider{width:1px;align-self:stretch;background:var(--dsw-alias-border-l1,#eef0f3)}
.qgl-panel{min-width:0;display:flex;flex-direction:column;gap:12px}
.qgl-card{overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#e5e6eb);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff)}
.qgl-cardHead{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 16px 0}
.qgl-cardHead h2{font-size:14px;line-height:20px;font-weight:650}
.qgl-cardBody{display:grid;gap:12px;padding:12px 16px 16px}
.qgl-list{display:grid;gap:8px}
.qgl-item{min-width:0;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 12px;align-items:center;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,#eef0f3);border-radius:12px;background:var(--dsw-alias-bg-layer-3,#fff)}
.qgl-itemMain{min-width:0;display:grid;gap:2px}
.qgl-itemMain strong,.qgl-itemMain .qgl-muted,.qgl-mono{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.qgl-itemMain strong{font-size:13px;line-height:18px;font-weight:650}
.qgl-mono{font:12px/18px ui-monospace,SFMono-Regular,Menlo,monospace}
.qgl-badge{display:inline-flex;align-items:center;min-height:22px;padding:0 8px;border-radius:999px;background:var(--dsw-alias-bg-module-platform,#f2f3f5);color:var(--dsw-alias-label-secondary,#646a73);font-size:11px;line-height:16px;white-space:nowrap}
.qgl-badge[data-kind="ok"]{color:var(--dsw-alias-state-success-primary,#20a162);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#20a162) 12%,transparent)}
.qgl-badge[data-kind="wait"]{color:var(--dsw-alias-state-warn-primary,#d97706);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 12%,transparent)}
.qgl-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.qgl-row input,.qgl-field input,.qgl-field textarea{min-width:0;padding:7px 10px;border:1px solid var(--dsw-alias-border-l2,#dfe1e5);border-radius:8px;color:inherit;background:var(--dsw-alias-bg-layer-1,#fff);font:inherit;font-size:13px}
.qgl-row input{flex:1 1 180px;height:34px}
.qgl-field{display:grid;gap:6px;color:var(--dsw-alias-label-secondary,#646a73);font-size:12px;line-height:18px;font-weight:560}
.qgl-field input,.qgl-field textarea{width:100%;color:var(--dsw-alias-label-primary,#1f2329)}
.qgl-field textarea{min-height:72px;resize:vertical}
.qgl-formGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.qgl-switch{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:38px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#eef0f3);border-radius:10px;color:var(--dsw-alias-label-primary,#1f2329);font-size:13px}
.qgl-switch input{width:16px;height:16px;accent-color:var(--qgl-blue)}
.qgl-chips{display:flex;flex-wrap:wrap;gap:6px}
.qgl-chip{padding:4px 10px;border:1px solid var(--dsw-alias-border-l2,#dfe1e5);border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;cursor:pointer}
.qgl-chip:hover{background:var(--dsw-alias-interactive-bg-hover,#f7f8fa)}
.qgl-cat{display:grid;gap:6px}
.qgl-cat strong{font-size:12px;line-height:18px;font-weight:650}
.qgl-details{border-top:1px solid var(--dsw-alias-border-l1,#eef0f3);padding-top:10px}
.qgl-details summary{cursor:pointer;color:var(--dsw-alias-label-secondary,#646a73);font-size:12px;line-height:18px}
.qgl-details pre{margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#646a73);font:12px/18px inherit}
.qgl-status{min-height:18px;font-size:12px;line-height:18px}
.qgl-status[data-kind=ok]{color:var(--dsw-alias-state-success-primary,#20a162)}
.qgl-status[data-kind=err]{color:var(--dsw-alias-state-danger-primary,#c53030)}
@media(max-width:860px){.qgl-layout{grid-template-columns:1fr}.qgl-divider{display:none}.qgl-formGrid{grid-template-columns:1fr}}
`;

function ensureStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

async function rpc(connection, method, payload = {}) {
  if (typeof connection?.rpc?.call !== "function") {
    throw new Error("DSH 连接不可用，无法打开 QQ冲浪指南设置");
  }
  const raw = await connection.rpc.call("/api", RPC_ENDPOINT, { method, payload });
  if (!raw || raw.ok === false) {
    const message = raw?.error?.message || raw?.error || "设置接口失败";
    throw new Error(typeof message === "string" ? message : "设置接口失败");
  }
  // rpc.call 成功时返回 { ok:true, value }；管理结果在 value 里。
  return raw.value && typeof raw.value === "object" ? raw.value : raw;
}

function el(tag, props, ...children) {
  return React.createElement(tag, props, ...children);
}

/** 设置页只取说明的第一句，完整 YAML 说明留给折叠区。 */
function summarizeDescription(text) {
  const first = String(text || "")
    .split(/\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!first) return "无描述";
  return first.length > 48 ? `${first.slice(0, 48)}…` : first;
}

function sessionLabel(sessionId) {
  if (!sessionId) return "尚未接入 DSH 会话";
  return sessionId.length > 22 ? `会话 ${sessionId.slice(0, 18)}…` : `会话 ${sessionId}`;
}

function SettingsApp(props) {
  const connection = props.connection;
  const [overview, setOverview] = React.useState(null);
  const [pack, setPack] = React.useState(null);
  const [status, setStatus] = React.useState("");
  const [kind, setKind] = React.useState("");
  const [bindGroup, setBindGroup] = React.useState("");
  const [newKeyword, setNewKeyword] = React.useState("");
  const [category, setCategory] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [versionDraft, setVersionDraft] = React.useState("");
  const [mentionWake, setMentionWake] = React.useState(false);
  const [keywordWake, setKeywordWake] = React.useState(false);
  const [defaultWake, setDefaultWake] = React.useState(false);
  const [muteSeconds, setMuteSeconds] = React.useState("");

  const note = (text, nextKind = "") => {
    setStatus(text);
    setKind(nextKind);
  };

  const syncPackDraft = (nextPack) => {
    setPack(nextPack);
    setVersionDraft(nextPack?.version || "");
    setMentionWake(Boolean(nextPack?.route?.mention?.wake));
    setKeywordWake(Boolean(nextPack?.route?.keyword?.wake));
    setDefaultWake(Boolean(nextPack?.route?.default?.wake));
    setMuteSeconds(nextPack?.mute ? String(nextPack.mute.muteSeconds ?? "") : "");
    const cats = nextPack ? Object.keys(nextPack.categories || {}).sort() : [];
    setCategory((current) => current || cats[0] || "");
  };

  const refresh = React.useCallback(
    async (packId) => {
      const data = await rpc(connection, "overview");
      setOverview(data.overview);
      const nextId = packId || pack?.packId || data.overview?.packs?.[0]?.id;
      if (nextId) {
        const loaded = await rpc(connection, "get_pack", { packId: nextId });
        syncPackDraft(loaded.pack);
      }
    },
    [connection, pack?.packId],
  );

  React.useEffect(() => {
    ensureStyles();
    refresh().catch((err) => note(err.message, "err"));
  }, []);

  const run = async (work) => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      note(err instanceof Error ? err.message : String(err), "err");
    } finally {
      setBusy(false);
    }
  };

  const apply = async (edit) => {
    if (!pack) return;
    const data = await rpc(connection, "apply_pack_edit", { packId: pack.packId, edit });
    syncPackDraft(data.pack);
    await refresh(pack.packId);
  };

  if (!overview) {
    return el("section", { className: "qgl-page" }, el("p", { className: "qgl-sub" }, status || "正在加载 QQ冲浪指南…"));
  }

  const categories = pack ? Object.keys(pack.categories || {}).sort() : [];
  const batches = overview.batches || [];

  return el(
    "section",
    { className: "qgl-page" },
    el(
      "header",
      { className: "qgl-title" },
      el(
        "div",
        { className: "qgl-brand" },
        el(
          "div",
          { className: "qgl-brandHeading" },
          el("div", { className: "qgl-brandName" }, "QQ冲浪指南"),
          el("div", { className: "qgl-brandVersion" }, "v0.5.0"),
        ),
        el("p", { className: "qgl-sub" }, "按策略包处理已绑定的 QQ 群，并把判断送进对应的 DSH 会话"),
      ),
      el(
        "div",
        { className: "qgl-titleActions" },
        el(
          "button",
          {
            type: "button",
            className: "qgl-btnGhost",
            disabled: busy,
            onClick: () => run(() => refresh(pack?.packId).then(() => note("已刷新", "ok"))),
          },
          "刷新",
        ),
        el(
          "button",
          {
            type: "button",
            className: "qgl-btnGhost",
            disabled: busy,
            onClick: () =>
              run(() =>
                rpc(connection, "reload")
                  .then(() => refresh(pack?.packId))
                  .then(() => note("缓存已重载", "ok")),
              ),
          },
          "强制重载",
        ),
      ),
    ),
    el(
      "p",
      { className: "qgl-meta" },
      `${overview.dryRun ? "演练模式" : "实际执行"} · 数据目录 ${overview.dataDir}`,
    ),
    el(
      "div",
      { className: "qgl-layout" },
      el(
        "aside",
        { className: "qgl-rail" },
        el("div", { className: "qgl-railLabel" }, "策略包"),
        ...(overview.packs || []).map((item) =>
          el(
            "button",
            {
              key: item.id,
              type: "button",
              className: "qgl-pack",
              "aria-selected": pack?.packId === item.id ? "true" : "false",
              onClick: () => run(() => refresh(item.id)),
            },
            el("strong", null, item.id),
            el("span", null, `v${item.version} · ${item.keywordCount} 词`),
          ),
        ),
      ),
      el("div", { className: "qgl-divider", "aria-hidden": "true" }),
      el(
        "div",
        { className: "qgl-panel" },
        el(
          "section",
          { className: "qgl-card" },
          el(
            "div",
            { className: "qgl-cardHead" },
            el("h2", null, "已绑定群"),
            el("span", { className: "qgl-badge" }, `${batches.length} 个`),
          ),
          el(
            "div",
            { className: "qgl-cardBody" },
            batches.length
              ? el(
                  "div",
                  { className: "qgl-list" },
                  ...batches.map((batch) =>
                    el(
                      "div",
                      { key: batch.groupOpenId, className: "qgl-item" },
                      el(
                        "div",
                        { className: "qgl-itemMain" },
                        el("strong", { className: "qgl-mono", title: batch.groupOpenId }, batch.groupOpenId),
                        el(
                          "span",
                          { className: "qgl-muted" },
                          `${batch.packId} · ${sessionLabel(batch.sessionId)}`,
                        ),
                        el("span", { className: "qgl-muted" }, `待处理 ${batch.pendingCount}`),
                      ),
                      el(
                        "span",
                        { className: "qgl-badge", "data-kind": batch.ready ? "ok" : "wait" },
                        batch.ready ? "批决策就绪" : "未就绪",
                      ),
                    ),
                  ),
                )
              : el("p", { className: "qgl-empty" }, "还没有绑定 QQ 群"),
            el(
              "div",
              { className: "qgl-row" },
              el("input", {
                value: bindGroup,
                placeholder: "群 OpenID",
                onChange: (ev) => setBindGroup(ev.target.value),
              }),
              el(
                "button",
                {
                  type: "button",
                  className: "qgl-btn",
                  disabled: busy || !pack,
                  onClick: () =>
                    run(() =>
                      rpc(connection, "bind_group", { groupOpenId: bindGroup, packId: pack?.packId }).then(() => {
                        setBindGroup("");
                        return refresh(pack?.packId);
                      }).then(() => note("已绑定", "ok")),
                    ),
                },
                "绑定到当前包",
              ),
            ),
          ),
        ),
        pack
          ? el(
              React.Fragment,
              null,
              el(
                "section",
                { className: "qgl-card" },
                el(
                  "div",
                  { className: "qgl-cardHead" },
                  el("h2", null, pack.packId),
                  el("span", { className: "qgl-badge" }, `v${pack.version}`),
                ),
                el(
                  "div",
                  { className: "qgl-cardBody" },
                  el("p", { className: "qgl-hint" }, summarizeDescription(pack.description)),
                  el(
                    "label",
                    { className: "qgl-field" },
                    "版本",
                    el("input", { value: versionDraft, onChange: (ev) => setVersionDraft(ev.target.value) }),
                  ),
                  el(
                    "details",
                    { className: "qgl-details" },
                    el("summary", null, "查看完整策略说明"),
                    el("pre", null, pack.description || "无描述"),
                  ),
                  el(
                    "div",
                    { className: "qgl-row" },
                    el(
                      "button",
                      {
                        type: "button",
                        className: "qgl-btn",
                        disabled: busy,
                        onClick: () =>
                          run(() =>
                            apply({ op: "set_meta", version: versionDraft }).then(() =>
                              note("元信息已保存", "ok"),
                            ),
                          ),
                      },
                      "保存元信息",
                    ),
                  ),
                ),
              ),
              el(
                "section",
                { className: "qgl-card" },
                el("div", { className: "qgl-cardHead" }, el("h2", null, "词表"), el("span", { className: "qgl-badge" }, `${pack.keywordCount || 0} 词`)),
                el(
                  "div",
                  { className: "qgl-cardBody" },
                  categories.length
                    ? categories.map((cat) =>
                        el(
                          "div",
                          { key: cat, className: "qgl-cat" },
                          el("strong", null, cat),
                          el(
                            "div",
                            { className: "qgl-chips" },
                            ...(pack.categories[cat] || []).map((term) =>
                              el(
                                "button",
                                {
                                  key: term,
                                  type: "button",
                                  className: "qgl-chip",
                                  title: "点击删除",
                                  disabled: busy,
                                  onClick: () =>
                                    run(() =>
                                      apply({ op: "remove_keyword", category: cat, term }).then(() => note(`已删除 ${term}`, "ok")),
                                    ),
                                },
                                term,
                              ),
                            ),
                          ),
                        ),
                      )
                    : el("p", { className: "qgl-empty" }, "当前策略包没有分类词表"),
                  el(
                    "div",
                    { className: "qgl-row" },
                    el("input", { value: category, placeholder: "分类名", onChange: (ev) => setCategory(ev.target.value) }),
                    el("input", { value: newKeyword, placeholder: "新关键词", onChange: (ev) => setNewKeyword(ev.target.value) }),
                    el(
                      "button",
                      {
                        type: "button",
                        className: "qgl-btn",
                        disabled: busy,
                        onClick: () =>
                          run(() =>
                            apply({ op: "add_keyword", category: category || categories[0], term: newKeyword }).then(() => {
                              setNewKeyword("");
                              note("已添加关键词", "ok");
                            }),
                          ),
                      },
                      "添加",
                    ),
                  ),
                ),
              ),
              el(
                "section",
                { className: "qgl-card" },
                el("div", { className: "qgl-cardHead" }, el("h2", null, "路由与禁言")),
                el(
                  "div",
                  { className: "qgl-cardBody" },
                  el("p", { className: "qgl-hint" }, "唤醒表示交给该群的 DSH 会话回复；禁言和撤回仍由插件直接执行。"),
                  el(
                    "label",
                    { className: "qgl-switch" },
                    "提及后唤醒",
                    el("input", { type: "checkbox", checked: mentionWake, onChange: (ev) => setMentionWake(ev.target.checked) }),
                  ),
                  el(
                    "label",
                    { className: "qgl-switch" },
                    "关键词后唤醒",
                    el("input", { type: "checkbox", checked: keywordWake, onChange: (ev) => setKeywordWake(ev.target.checked) }),
                  ),
                  el(
                    "label",
                    { className: "qgl-switch" },
                    "默认唤醒",
                    el("input", { type: "checkbox", checked: defaultWake, onChange: (ev) => setDefaultWake(ev.target.checked) }),
                  ),
                  pack.mute
                    ? el(
                        "label",
                        { className: "qgl-field" },
                        "禁言秒数",
                        el("input", {
                          type: "number",
                          value: muteSeconds,
                          onChange: (ev) => setMuteSeconds(ev.target.value),
                        }),
                      )
                    : null,
                  el(
                    "div",
                    { className: "qgl-row" },
                    el(
                      "button",
                      {
                        type: "button",
                        className: "qgl-btn",
                        disabled: busy,
                        onClick: () =>
                          run(() => {
                            const route = {
                              order: pack.route.order,
                              mention: {
                                ...(pack.route.mention || {}),
                                wake: mentionWake,
                                buffer: pack.route.mention?.buffer !== false,
                              },
                              keyword: pack.route.keyword ? { ...pack.route.keyword, wake: keywordWake } : undefined,
                              default: {
                                ...(pack.route.default || {}),
                                wake: defaultWake,
                                buffer: pack.route.default?.buffer !== false,
                              },
                            };
                            const mute = pack.mute
                              ? { ...pack.mute, muteSeconds: Number(muteSeconds || pack.mute.muteSeconds) }
                              : pack.mute;
                            return apply({ op: "set_route_mute", route, mute }).then(() => note("路由与禁言已保存", "ok"));
                          }),
                      },
                      "保存路由与禁言",
                    ),
                  ),
                ),
              ),
              el(
                "section",
                { className: "qgl-card" },
                el("div", { className: "qgl-cardHead" }, el("h2", null, "本包绑定的群")),
                el(
                  "div",
                  { className: "qgl-cardBody" },
                  (pack.boundGroups || []).length
                    ? el(
                        "div",
                        { className: "qgl-list" },
                        ...(pack.boundGroups || []).map((gid) =>
                          el(
                            "div",
                            { key: gid, className: "qgl-item" },
                            el("code", { className: "qgl-mono", title: gid }, gid),
                            el(
                              "button",
                              {
                                type: "button",
                                className: "qgl-btnGhost",
                                disabled: busy,
                                onClick: () =>
                                  run(() =>
                                    rpc(connection, "unbind_group", { groupOpenId: gid })
                                      .then(() => refresh(pack.packId))
                                      .then(() => note("已解绑", "ok")),
                                  ),
                              },
                              "解绑",
                            ),
                          ),
                        ),
                      )
                    : el("p", { className: "qgl-empty" }, "这个策略包还没有绑定群"),
                ),
              ),
            )
          : el("section", { className: "qgl-card" }, el("div", { className: "qgl-cardBody" }, el("p", { className: "qgl-empty" }, "请选择左侧策略包"))),
      ),
    ),
    el("p", { className: "qgl-status", "data-kind": kind }, status),
  );
}

export function apply(ctx) {
  ctx.effect(() => {
    ensureStyles();
    return ctx.slots.inject("settings.section", () =>
      ctx.slots.register(
        {
          name: "settings.section",
          id: "qq-group-listener",
          order: 22,
          label: () => "QQ冲浪指南",
        },
        (props) => SettingsApp({ ...props, connection: ctx.connection }),
      ),
    );
  }, "qq-group-listener: settings");
}

export default { name, inject, apply };

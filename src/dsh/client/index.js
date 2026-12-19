/**
 * DSH 设置页客户端：在「设置」里注册「QQ冲浪指南」。
 * 联动：通过 ctx.connection.rpc.call 访问 /api/qq-group-listener；改完策略包后引擎按 mtime 热重载。
 * 注意：页面不直接读写仓库文件；必须走 DSH 连接层，裸 fetch 过不了宿主鉴权。
 */

import * as React from "react";

export const name = "qq-group-listener-settings";
export const inject = ["slots", "connection"];

const RPC_ENDPOINT = "qq-group-listener";

const CSS = `
.qgl-admin{display:grid;gap:16px;padding:8px 4px 24px;color:var(--text,inherit);max-width:1280px}
.qgl-header,.qgl-actions,.qgl-row,.qgl-editor-head{display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between}
.qgl-header h1{margin:0;font-size:1.4rem}
.qgl-sub,.qgl-meta,.qgl-hint,.qgl-muted,.qgl-empty,.qgl-note{margin:4px 0 0;color:var(--muted,#888);font-size:.9rem}
.qgl-grid{display:grid;grid-template-columns:minmax(240px,320px) 1fr;gap:16px}
@media(max-width:900px){.qgl-grid{grid-template-columns:1fr}}
.qgl-panel,.qgl-section{display:grid;gap:10px;padding:12px;border:1px solid var(--border,#ddd);border-radius:10px}
.qgl-pack,.qgl-item{display:grid;gap:4px;width:100%;text-align:left;padding:10px 12px;border-radius:10px;border:1px solid var(--border,#ddd);background:transparent;color:inherit;font:inherit;cursor:pointer}
.qgl-pack.is-active,.qgl-item.is-active{border-color:var(--accent,#4c6ef5)}
.qgl-chip{margin:0 6px 6px 0;padding:4px 10px;border-radius:999px;border:1px solid var(--border,#ddd);background:transparent;color:inherit;cursor:pointer}
.qgl-btn{padding:8px 14px;border:0;border-radius:8px;background:var(--accent,#4c6ef5);color:#fff;font:inherit;cursor:pointer}
.qgl-btn--ghost{background:transparent;color:inherit;border:1px solid var(--border,#ddd)}
.qgl-field{display:grid;gap:4px;font-size:.85rem}
.qgl-field input,.qgl-field select,.qgl-row input{padding:8px 10px;border-radius:8px;border:1px solid var(--border,#ddd);background:transparent;color:inherit;font:inherit}
.qgl-form-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px}
.qgl-status[data-kind=ok]{color:#2a9d6e}.qgl-status[data-kind=err]{color:#c44}
.qgl-hidden{display:none!important}
`;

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

function SettingsApp(props) {
  const connection = props.connection;
  const [overview, setOverview] = React.useState(null);
  const [pack, setPack] = React.useState(null);
  const [status, setStatus] = React.useState("");
  const [kind, setKind] = React.useState("");
  const [bindGroup, setBindGroup] = React.useState("");
  const [newKeyword, setNewKeyword] = React.useState("");
  const [category, setCategory] = React.useState("");

  const note = (text, nextKind = "") => {
    setStatus(text);
    setKind(nextKind);
  };

  const refresh = React.useCallback(async (packId) => {
    const data = await rpc(connection, "overview");
    setOverview(data.overview);
    const nextId = packId || pack?.packId || data.overview?.packs?.[0]?.id;
    if (nextId) {
      const loaded = await rpc(connection, "get_pack", { packId: nextId });
      setPack(loaded.pack);
    }
  }, [connection, pack?.packId]);

  React.useEffect(() => {
    refresh().catch((err) => note(err.message, "err"));
  }, []);

  const apply = async (edit) => {
    if (!pack) return;
    const data = await rpc(connection, "apply_pack_edit", { packId: pack.packId, edit });
    setPack(data.pack);
    await refresh(pack.packId);
  };

  if (!overview) {
    return el("section", { className: "qgl-admin" }, el("p", { className: "qgl-meta" }, status || "正在加载 QQ 冲浪指南…"));
  }

  const categories = pack ? Object.keys(pack.categories || {}).sort() : [];

  return el(
    "section",
    { className: "qgl-admin" },
    el("style", null, CSS),
    el(
      "header",
      { className: "qgl-header" },
      el("div", null, el("h1", null, "QQ冲浪指南"), el("p", { className: "qgl-sub" }, "策略包、群绑定和已接入的 DSH 群会话")),
      el(
        "div",
        { className: "qgl-actions" },
        el("button", { type: "button", className: "qgl-btn qgl-btn--ghost", onClick: () => refresh(pack?.packId).then(() => note("已刷新", "ok")).catch((err) => note(err.message, "err")) }, "刷新"),
        el("button", { type: "button", className: "qgl-btn qgl-btn--ghost", onClick: () => rpc(connection, "reload").then(() => refresh(pack?.packId)).then(() => note("缓存已重载", "ok")).catch((err) => note(err.message, "err")) }, "强制重载"),
      ),
    ),
    el("p", { className: "qgl-meta" }, `数据目录 ${overview.dataDir} · ${overview.dryRun ? "演练模式" : "实际执行"}`),
    el(
      "div",
      { className: "qgl-grid" },
      el(
        "aside",
        { className: "qgl-panel" },
        el("h2", null, "已绑定群与会话"),
        ...(overview.batches || []).map((batch) =>
          el(
            "div",
            { key: batch.groupOpenId, className: "qgl-item" },
            el("strong", null, batch.groupOpenId),
            el("span", { className: "qgl-muted" }, `${batch.packId} · ${batch.sessionId ? `会话 ${batch.sessionId}` : "尚未接入 DSH 会话"}`),
            el("span", { className: "qgl-muted" }, `待处理 ${batch.pendingCount} · ${batch.ready ? "批决策就绪" : "未就绪"}`),
          ),
        ),
        el("h2", null, "策略包"),
        ...(overview.packs || []).map((item) =>
          el(
            "button",
            {
              key: item.id,
              type: "button",
              className: `qgl-pack${pack?.packId === item.id ? " is-active" : ""}`,
              onClick: () => refresh(item.id).catch((err) => note(err.message, "err")),
            },
            el("strong", null, item.id),
            el("span", { className: "qgl-muted" }, `v${item.version} · ${item.keywordCount} 词`),
          ),
        ),
        el(
          "div",
          { className: "qgl-row" },
          el("input", { value: bindGroup, placeholder: "群 OpenID", onChange: (ev) => setBindGroup(ev.target.value) }),
          el("button", {
            type: "button",
            className: "qgl-btn",
            onClick: () =>
              rpc(connection, "bind_group", { groupOpenId: bindGroup, packId: pack?.packId })
                .then(() => {
                  setBindGroup("");
                  return refresh(pack?.packId);
                })
                .then(() => note("已绑定", "ok"))
                .catch((err) => note(err.message, "err")),
          }, "绑定到当前包"),
        ),
      ),
      pack
        ? el(
            "main",
            { className: "qgl-panel" },
            el("div", { className: "qgl-editor-head" }, el("h2", null, pack.packId), el("span", { className: "qgl-muted" }, pack.description || "无描述")),
            el(
              "section",
              { className: "qgl-section" },
              el("h3", null, "元信息"),
              el("label", { className: "qgl-field" }, "描述", el("input", { defaultValue: pack.description, id: "qgl-desc" })),
              el("label", { className: "qgl-field" }, "版本", el("input", { defaultValue: pack.version, id: "qgl-ver" })),
              el("button", {
                type: "button",
                className: "qgl-btn",
                onClick: () =>
                  apply({
                    op: "set_meta",
                    description: document.getElementById("qgl-desc")?.value ?? pack.description,
                    version: document.getElementById("qgl-ver")?.value ?? pack.version,
                  })
                    .then(() => note("元信息已保存", "ok"))
                    .catch((err) => note(err.message, "err")),
              }, "保存元信息"),
            ),
            el(
              "section",
              { className: "qgl-section" },
              el("h3", null, "词表"),
              ...categories.map((cat) =>
                el(
                  "div",
                  { key: cat },
                  el("strong", null, cat),
                  el(
                    "div",
                    null,
                    ...(pack.categories[cat] || []).map((term) =>
                      el("button", {
                        key: term,
                        type: "button",
                        className: "qgl-chip",
                        title: "点击删除",
                        onClick: () => apply({ op: "remove_keyword", category: cat, term }).then(() => note(`已删除 ${term}`, "ok")).catch((err) => note(err.message, "err")),
                      }, term),
                    ),
                  ),
                ),
              ),
              el(
                "div",
                { className: "qgl-row" },
                el("input", { value: category, placeholder: "分类名", onChange: (ev) => setCategory(ev.target.value) }),
                el("input", { value: newKeyword, placeholder: "新关键词", onChange: (ev) => setNewKeyword(ev.target.value) }),
                el("button", {
                  type: "button",
                  className: "qgl-btn",
                  onClick: () =>
                    apply({ op: "add_keyword", category: category || categories[0], term: newKeyword })
                      .then(() => {
                        setNewKeyword("");
                        note("已添加关键词", "ok");
                      })
                      .catch((err) => note(err.message, "err")),
                }, "添加"),
              ),
            ),
            el(
              "section",
              { className: "qgl-section" },
              el("h3", null, "路由与禁言"),
              el("p", { className: "qgl-note" }, "唤醒表示交给该群的 DSH 会话回复；禁言和撤回仍由插件直接执行。"),
              el(
                "div",
                { className: "qgl-form-grid" },
                el("label", { className: "qgl-field" }, "提及后唤醒", el("input", { type: "checkbox", defaultChecked: Boolean(pack.route?.mention?.wake), id: "qgl-mention-wake" })),
                el("label", { className: "qgl-field" }, "关键词后唤醒", el("input", { type: "checkbox", defaultChecked: Boolean(pack.route?.keyword?.wake), id: "qgl-keyword-wake" })),
                el("label", { className: "qgl-field" }, "默认唤醒", el("input", { type: "checkbox", defaultChecked: Boolean(pack.route?.default?.wake), id: "qgl-default-wake" })),
                pack.mute
                  ? el("label", { className: "qgl-field" }, "禁言秒数", el("input", { type: "number", defaultValue: pack.mute.muteSeconds, id: "qgl-mute-seconds" }))
                  : null,
              ),
              el("button", {
                type: "button",
                className: "qgl-btn",
                onClick: () => {
                  const route = {
                    order: pack.route.order,
                    mention: { ...(pack.route.mention || {}), wake: Boolean(document.getElementById("qgl-mention-wake")?.checked), buffer: pack.route.mention?.buffer !== false },
                    keyword: pack.route.keyword
                      ? { ...pack.route.keyword, wake: Boolean(document.getElementById("qgl-keyword-wake")?.checked) }
                      : undefined,
                    default: { ...(pack.route.default || {}), wake: Boolean(document.getElementById("qgl-default-wake")?.checked), buffer: pack.route.default?.buffer !== false },
                  };
                  const mute = pack.mute
                    ? { ...pack.mute, muteSeconds: Number(document.getElementById("qgl-mute-seconds")?.value || pack.mute.muteSeconds) }
                    : pack.mute;
                  apply({ op: "set_route_mute", route, mute })
                    .then(() => note("路由与禁言已保存", "ok"))
                    .catch((err) => note(err.message, "err"));
                },
              }, "保存路由与禁言"),
            ),
            el(
              "section",
              { className: "qgl-section" },
              el("h3", null, "本包绑定的群"),
              ...(pack.boundGroups || []).map((gid) =>
                el(
                  "div",
                  { key: gid, className: "qgl-row" },
                  el("code", null, gid),
                  el("button", {
                    type: "button",
                    className: "qgl-btn qgl-btn--ghost",
                    onClick: () => rpc(connection, "unbind_group", { groupOpenId: gid }).then(() => refresh(pack.packId)).then(() => note("已解绑", "ok")).catch((err) => note(err.message, "err")),
                  }, "解绑"),
                ),
              ),
            ),
          )
        : el("main", { className: "qgl-panel" }, el("p", { className: "qgl-empty" }, "请选择左侧策略包")),
    ),
    el("p", { className: "qgl-status", "data-kind": kind }, status),
  );
}

export function apply(ctx) {
  ctx.effect(() => {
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

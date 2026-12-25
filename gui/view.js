// 面板的画面：顶部概览，中间是公告、任务、工蜂、公告板，底部发消息；点齿轮换成设置页。只用宿主自带的 ui.* 组件和语义色。
const ui = require("@opencode/ui");

const LABEL = Object.freeze({ size: 12, lineHeight: 16, color: "text-weaker" });
const BODY = Object.freeze({ size: 13, lineHeight: 19, color: "text-base" });
const TASK_COLOR = { open: "text-weaker", waiting: "text-weaker", claimed: "text-interactive", done: "status-success", failed: "status-danger" };
const STATE_COLOR = { running: "text-interactive", finished: "status-success", stopped: "status-warning" };
const WORKER_COLOR = { busy: "text-interactive", failed: "status-danger", interrupted: "status-warning" };
const KIND_COLOR = { blocker: "status-danger", request: "status-warning", decision: "text-interactive", proposal: "status-info", done: "status-success" };

// 收件人下拉里“写入公告”的值；工蜂名字不会以冒号开头
const NOTICE = ":notice";

const view_ = { NOTICE };

function section(title, count, children) {
    return ui.col({ key: `section-${title}`, w: "full", gap: 6 }, [
        ui.row({ gap: 6, px: 16 }, [ui.text(title, LABEL, { weight: "medium", color: "text-weak" }), ui.text(String(count), LABEL)]),
        ui.col({ w: "full", px: 8, gap: 1 }, children),
    ]);
}

function glyph(state) {
    const box = (child) => ui.row({ w: 16, h: 19, center: true, shrink: false }, [child]);
    if (state === "claimed") return box(ui.loader({ size: 13 }));
    if (state === "done") return box(ui.icon("check", { size: 14, color: "status-success" }));
    if (state === "failed") return box(ui.icon("close", { size: 14, color: "status-danger" }));
    return box(ui.box({ w: 9, h: 9, radius: 5, border: "border-strong", borderWidth: 1.2 }));
}

function field(name, text) {
    return ui.col({ w: "full", gap: 1 }, [ui.text(name, LABEL), ui.text(text, BODY, { wrap: true, selectable: true, color: "text-weak", dir: "auto" })]);
}

function taskRow(env, sid, t, done) {
    const T = env.I18n.T;
    const id = `${sid}:${t.id}`;
    const state = t.state === "open" && t.deps.some((d) => !done.has(d)) ? "waiting" : t.state;
    const opened = env.open.has(id);
    const meta = [T(`task.${state}`)];
    if (t.owner) meta.push(t.owner);
    if (state === "waiting") meta.push(T("deps", { ids: t.deps.join(", ") }));
    const body = [
        ui.text(`${t.id}. ${t.title}`, BODY, { color: "text-strong", truncate: !opened, wrap: opened, minW: 0, dir: "auto" }),
        ui.text(meta.join(" · "), LABEL, { color: TASK_COLOR[state], truncate: true }),
    ];
    if (opened) {
        body.push(ui.text(t.detail, BODY, { wrap: true, selectable: true, color: "text-weak", mt: 4, dir: "auto" }));
        if (t.files.length) body.push(field(T("files"), t.files.join(", ")));
        if (t.result) body.push(field(T("result"), t.result));
        if (t.evidence) body.push(field(T("evidence"), t.evidence));
    }
    return ui.row(
        { key: `task-${t.id}`, w: "full", gap: 8, px: 8, py: 6, radius: 6, align: "start", hover: "surface-hover", focusable: true, role: "button", label: t.title, onPress: () => env.toggle(id) },
        [glyph(state), ui.col({ grow: 1, shrink: true, minW: 0, gap: opened ? 4 : 0 }, body)]
    );
}

function workerRow(env, w, tasks) {
    const task = tasks.find((t) => t.state === "claimed" && t.owner === w.name);
    return ui.row(
        { key: `worker-${w.session}`, w: "full", gap: 8, px: 8, py: 5, radius: 6, align: "center", hover: "surface-hover", focusable: true, role: "button", label: w.name, onPress: () => env.openSession(w.session) },
        [
            ui.row({ w: 16, center: true, shrink: false }, [ui.box({ w: 7, h: 7, radius: 4, fill: WORKER_COLOR[w.status] || "surface-4" })]),
            ui.text(w.name, BODY, { color: "text-strong", noWrap: true }),
            ui.text(task ? `${task.id}. ${task.title}` : env.I18n.T(`worker.${w.status}`), LABEL, { grow: 1, shrink: true, minW: 0, truncate: true }),
            ui.text(money(env, w.cost), LABEL, { tabular: true, noWrap: true }),
        ]
    );
}

function money(env, n) {
    return env.I18n.Number(n, { style: "currency", maxFraction: 3 });
}

function postRow(env, p) {
    const T = env.I18n.T;
    return ui.col({ key: `post-${p.seq}`, w: "full", px: 8, py: 6, gap: 2 }, [
        ui.row({ w: "full", gap: 6, align: "center" }, [
            ui.text(p.to ? `${p.author} → ${p.to}` : p.author, LABEL, { color: "text-strong", weight: "medium", truncate: true }),
            ui.text(T(`kind.${p.kind}`), LABEL, { color: KIND_COLOR[p.kind] || "text-weak", noWrap: true }),
            ui.spacer(),
            ui.text(env.I18n.Date(p.created, "time"), LABEL, { tabular: true, noWrap: true }),
        ]),
        ui.text(p.text, BODY, { wrap: true, selectable: true, dir: "auto" }),
    ]);
}

function message(env, title, text, action) {
    const children = [ui.icon("swarm", { size: 24, color: "icon-weak" })];
    if (title) children.push(ui.text(title, BODY, { color: "text-strong", weight: "medium", textAlign: "center" }));
    children.push(ui.text(text, BODY, { color: "text-weak", wrap: true, textAlign: "center", maxW: 300 }));
    if (action) children.push(action);
    return ui.col({ w: "full", h: "full", center: true, gap: 8, pad: 24, fill: "bg-base" }, children);
}

function gear(env, sid) {
    return ui.iconButton({ key: "settings", icon: "settings-gear", size: "small", variant: "ghost-muted", label: env.I18n.T("settings"), help: env.I18n.T("settings"), onPress: () => env.openSettings(sid) });
}

// 还没有蜂群、读取失败时也能进设置：右上角放齿轮，内容照旧居中
function withGear(env, sid, content) {
    return ui.col({ w: "full", h: "full", fill: "bg-base" }, [content, ui.row({ pin: { top: 10, right: 12 } }, [gear(env, sid)])]);
}

function testResult(env, test) {
    const T = env.I18n.T;
    if (!test) return ui.text(T("testHint"), LABEL, { wrap: true });
    if (test.running) return ui.text(T("testing"), LABEL);
    if (test.ok) return ui.text(T("testOk", { seconds: env.I18n.Number(test.ms / 1000, { maxFraction: 1 }) }), LABEL, { color: "status-success", wrap: true });
    const why = test.timeout ? T("testTimeout") : test.error;
    return ui.text(why ? `${T("testFailed")}: ${why}` : T("testFailed"), LABEL, { color: "status-danger", wrap: true, selectable: true });
}

function settingsPage(env, st) {
    const T = env.I18n.T;
    const head = ui.row({ key: "settings-head", w: "full", px: 12, py: 10, gap: 6, align: "center", shrink: false }, [
        ui.iconButton({ key: "settings-back", icon: "arrow-left", size: "small", variant: "ghost-muted", label: T("back"), help: T("back"), onPress: () => env.closeSettings() }),
        ui.text(T("settings"), BODY, { color: "text-strong", weight: "medium" }),
    ]);
    const page = (body) => ui.col({ w: "full", h: "full", fill: "bg-base" }, [head, ui.divider({ color: "border-weak" }), body]);
    if (st.error) return page(message(env, null, T("settingsFailed"), ui.button({ text: T("retry"), size: "small", onPress: () => env.reloadSettings(st) })));
    if (!st.data) return page(ui.col({ w: "full", grow: 1, center: true }, [ui.loader()]));

    const { model, lead, models } = st.data;
    const find = (ref) => ref && models.find((m) => m.providerID === ref.providerID && m.id === ref.id);
    const info = find(model);
    const describe = (ref) => {
        const m = find(ref);
        return m ? `${m.provider} / ${m.name}` : `${ref.providerID} / ${ref.id}`;
    };
    // 保存的级别后来没了：仍列出来，用户才看得到，也能改回默认
    const gone = !!(info && model.variant && !info.variants.includes(model.variant));
    const levels = info ? (gone ? [...info.variants, model.variant] : info.variants) : [];
    const base = info && info.defaultVariant;
    const testing = !!(st.test && st.test.running);

    const rows = [
        ui.col({ key: "settings-model", w: "full", gap: 6 }, [
            ui.text(T("model"), LABEL, { weight: "medium", color: "text-weak" }),
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.col({ grow: 1, shrink: true, minW: 0 }, [
                    ui.text(model ? describe(model) : T("followLead"), BODY, { color: "text-strong", truncate: true }),
                    !model && lead ? ui.text(describe(lead) + (lead.variant && lead.variant !== "default" ? ` · ${lead.variant}` : ""), LABEL, { truncate: true }) : null,
                ]),
                ui.button({ key: "settings-pick", text: T("change"), size: "small", variant: "outline", disabled: st.busy, onPress: () => env.pickModel(st) }),
            ]),
            model && !info ? ui.text(T("unavailable"), LABEL, { color: "status-warning", wrap: true }) : null,
        ]),
        ui.col({ key: "settings-effort", w: "full", gap: 6 }, [
            ui.text(T("effort"), LABEL, { weight: "medium", color: "text-weak" }),
            levels.length
                ? ui.row({ w: "full" }, [
                      ui.select({
                          key: "settings-variant",
                          label: T("effort"),
                          value: model.variant || "",
                          options: [{ value: "", label: base ? T("effortDefaultIs", { level: base }) : T("effortDefault") }, ...levels.map((v) => ({ value: v, label: v }))],
                          disabled: st.busy,
                          onChange: (e) => env.setVariant(st, e.value || ""),
                      }),
                  ])
                : ui.text(model ? T("effortNone") : T("effortLead"), BODY, { color: "text-weak", wrap: true }),
            gone ? ui.text(T("effortGone"), LABEL, { color: "status-warning", wrap: true }) : null,
        ]),
        ui.col({ key: "settings-test", w: "full", gap: 6, align: "start" }, [
            ui.button({ key: "settings-test-run", text: T("test"), size: "small", variant: "outline", loading: testing, disabled: testing || st.busy || !!(model && !info), onPress: () => env.test(st) }),
            testResult(env, st.test),
        ]),
        ui.text(T("settingsHint"), LABEL, { wrap: true }),
    ];
    return page(ui.col({ key: "settings-body", w: "full", grow: 1, minH: 0, shrink: true, scrollY: true, px: 16, py: 14, gap: 18 }, rows));
}

view_.panel = function (env, view, props, entry, version) {
    const T = env.I18n.T;
    const sid = props.sessionId;
    return view.Memo(`swarm-${sid}`, `${version}:${env.editor.Version()}:${env.I18n.Locale().id}`, () => {
        const st = env.settings();
        if (st && st.sessionId === sid) return settingsPage(env, st);
        const b = entry && entry.board;
        if (!b && entry && entry.error) {
            return withGear(env, sid, message(env, null, T("loadFailed"), ui.button({ text: T("retry"), size: "small", onPress: () => env.reload(sid) })));
        }
        if (!b) return entry && !entry.loading ? withGear(env, sid, message(env, T("emptyTitle"), T("emptyText"))) : ui.col({ w: "full", h: "full", center: true }, [ui.loader()]);

        const done = new Set(b.tasks.filter((t) => t.state === "done").map((t) => t.id));
        const running = b.state === "running";
        const head = [
            ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.progressCircle({ percentage: b.tasks.length ? (100 * done.size) / b.tasks.length : 0, progress: STATE_COLOR[b.state] }),
                ui.text(`${T(`state.${b.state}`)} ${done.size}/${b.tasks.length}`, BODY, { color: "text-strong", weight: "medium", tabular: true, noWrap: true }),
                ui.text(`${T("steps", { n: b.steps, max: b.maxSteps })} · ${money(env, b.cost)}`, LABEL, { tabular: true, truncate: true, shrink: true, minW: 0 }),
                ui.spacer(),
                running ? ui.button({ key: "stop", text: T("stop"), size: "small", variant: "outline", onPress: () => env.stop(sid) }) : null,
                gear(env, sid),
            ]),
            ui.text(b.goal, BODY, { color: "text-weak", wrap: true, maxLines: 2, dir: "auto" }),
        ];
        const posts = b.posts.slice().reverse();
        const children = [
            ui.col({ key: "head", w: "full", px: 16, py: 12, gap: 6, shrink: false }, head),
            ui.divider({ color: "border-weak" }),
            ui.col({ key: "body", w: "full", grow: 1, minH: 0, shrink: true, scrollY: true, py: 12, gap: 16 }, [
                section(T("notice"), b.noticeVersion ? `v${b.noticeVersion}` : "", [
                    b.notice ? ui.text(b.notice, BODY, { px: 8, wrap: true, selectable: true, dir: "auto" }) : ui.text(T("noNotice"), LABEL, { px: 8 }),
                ]),
                section(T("tasks"), b.tasks.length, b.tasks.map((t) => taskRow(env, sid, t, done))),
                section(T("workers"), b.workers.length, b.workers.map((w) => workerRow(env, w, b.tasks))),
                section(T("board"), posts.length, posts.length ? posts.map((p) => postRow(env, p)) : [ui.text(T("noPosts"), LABEL, { px: 8 })]),
            ]),
        ];
        if (running) {
            children.push(
                ui.divider({ color: "border-weak" }),
                ui.col({ key: "compose", w: "full", px: 12, py: 10, gap: 8, shrink: false }, [
                    ui.field({ key: "swarm-message", editor: env.editor, placeholder: T("placeholder"), label: T("placeholder"), w: "full", onSubmit: () => env.send(sid) }),
                    ui.row({ w: "full", align: "center", gap: 8 }, [
                        ui.select({ key: "swarm-to", value: env.to(), options: [{ value: "", label: T("everyone") }, ...b.workers.map((w) => ({ value: w.name, label: w.name })), { value: NOTICE, label: T("toNotice") }], onChange: (e) => env.setTo(e.value || "") }),
                        ui.spacer(),
                        ui.button({ text: T("send"), size: "small", variant: "primary", disabled: !env.editor.Text().trim(), onPress: () => env.send(sid) }),
                    ]),
                ])
            );
        }
        return ui.col({ w: "full", h: "full", fill: "bg-base" }, children);
    });
};

module.exports = view_;

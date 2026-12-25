// 蜂群面板：读服务端的快照，收到 changed 事件就重读。所有状态都在服务端，这里只显示。
const plugin = require("@opencode/plugin");
const view_ = require("./view");

const RPC = "swarm-board";
const NOTICE = view_.NOTICE;

module.exports = plugin.defineWindow((ctx) => {
    const { Server, Sessions, Layout, Toast, Tabs, I18n } = ctx.services;
    const changed = ctx.CreateSignal();
    const editor = ctx.CreateEditor();
    /** @type {Map<string, {board: any, error: boolean, loading: boolean, again: boolean}>} */
    const cache = new Map();
    const open = new Set(); // 展开了详情的任务
    let to = "";
    let timer = null;

    const keyOf = (sessionId) => {
        const s = Sessions.Get(sessionId);
        return `${s ? s.serverId : ""}:${sessionId}`;
    };

    async function call(sessionId, method, input) {
        const s = Sessions.Get(sessionId);
        const res = await Server.RpcAsync(RPC, method, Object.assign({ sessionID: sessionId }, input), { directory: s ? s.directory : undefined });
        if (!res || !res.ok) throw new Error((res && res.error) || "");
        const json = res.json || {};
        return json.output || (json.data && json.data.output) || json;
    }

    function load(sessionId) {
        const key = keyOf(sessionId);
        const entry = cache.get(key) || { board: null, error: false, loading: false, again: false };
        cache.set(key, entry);
        if (entry.loading) {
            entry.again = true;
            return;
        }
        entry.loading = true;
        task.spawn(async () => {
            try {
                entry.board = (await call(sessionId, "snapshot")).board || null;
                entry.error = false;
            } catch (_) {
                entry.error = true;
            }
            entry.loading = false;
            changed.Fire();
            if (entry.again) {
                entry.again = false;
                load(sessionId);
            }
        });
    }

    const get = (sessionId) => cache.get(keyOf(sessionId));

    function reload() {
        const s = Sessions.Routed();
        if (s) load(s.id);
    }

    // 帖子和步数变化很密，合并成最多每 0.3 秒读一次
    function soon() {
        if (timer) return;
        timer = task.delay(0.3, () => {
            timer = null;
            reload();
        });
    }

    async function act(sessionId, method, input) {
        try {
            const out = await call(sessionId, method, input);
            if (out && out.ok === false) throw new Error(out.error || "");
            load(sessionId);
            return true;
        } catch (err) {
            Toast.Error(I18n.T("requestFailed"), String((err && err.message) || ""));
            return false;
        }
    }

    // 公告只能整篇替换，先读最新全文再接上新行，免得盖掉主 agent 刚写的内容
    async function append(sessionId, text) {
        let board;
        try {
            board = (await call(sessionId, "snapshot")).board;
        } catch (err) {
            Toast.Error(I18n.T("requestFailed"), String((err && err.message) || ""));
            return false;
        }
        return act(sessionId, "notice", { text: board && board.notice ? `${board.notice}\n${text}` : text });
    }

    Server.OnEvent(`rpc.${RPC}.changed`).Connect((event) => {
        const data = (event.data && event.data.data) || event.data || {};
        const s = Sessions.Routed();
        if (data.started && s && s.id === data.swarm) Layout.OpenPanel("board");
        soon();
    });
    Sessions.RoutedChanged.Connect((s) => {
        to = "";
        if (s) load(s.id);
    });
    // 工蜂的忙闲和费用来自会话本身
    Sessions.Changed.Connect((s) => {
        const r = Sessions.Routed();
        const e = r && get(r.id);
        if (e && e.board && e.board.workers.some((w) => w.session === s.id)) soon();
    });
    Server.Connected.Connect((up) => {
        if (up) reload();
    });
    reload();

    const env = {
        I18n,
        editor,
        open,
        to: () => to,
        setTo(name) {
            to = name;
            changed.Fire();
        },
        toggle(id) {
            if (!open.delete(id)) open.add(id);
            changed.Fire();
        },
        openSession: (id) => Tabs.Open({ sessionId: id }),
        reload: load,
        stop: (sessionId) => act(sessionId, "stop"),
        async send(sessionId) {
            const text = editor.Text().trim();
            if (!text) return;
            const sent = to === NOTICE ? await append(sessionId, text) : await act(sessionId, "post", to ? { text, to } : { text });
            if (sent) editor.SetText("");
        },
    };

    ctx.AddPanel({
        id: "board",
        title: I18n.T("title"),
        description: I18n.T("description"),
        icon: "swarm",
        width: 420,
        mobile: { kind: "tab", title: I18n.T("title"), order: 60 },
        render(view, props) {
            const entry = get(props.sessionId);
            if (!entry) task.defer(() => load(props.sessionId));
            return view_.panel(env, view, props, entry, changed.Version());
        },
    });

    ctx.AddComposerPill({
        id: "status",
        show(props) {
            const entry = get(props.sessionId);
            const b = entry && entry.board;
            if (!b) return null;
            const done = b.tasks.filter((t) => t.state === "done").length;
            const tone = b.state === "running" ? "accent" : b.state === "stopped" || done < b.tasks.length ? "warning" : "success";
            return { label: I18n.T("pill", { done, total: b.tasks.length }), icon: "swarm", tone };
        },
        run: () => Layout.OpenPanel("board"),
    });

    ctx.AddCommand({
        id: "toggle",
        title: I18n.T("toggle"),
        keywords: "swarm board 蜂群 公告板",
        requiresSession: true,
        slash: { name: "swarm" },
        run: () => Layout.TogglePanel("board"),
    });
});

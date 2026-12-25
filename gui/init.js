// 蜂群面板：读服务端的快照，收到 changed 事件就重读。所有状态都在服务端，这里只显示。
const plugin = require("@opencode/plugin");
const view_ = require("./view");

const RPC = "swarm-board";
const NOTICE = view_.NOTICE;

module.exports = plugin.defineWindow((ctx) => {
    const { Server, Sessions, Layout, Toast, Tabs, I18n, Dialog } = ctx.services;
    const changed = ctx.CreateSignal();
    const editor = ctx.CreateEditor();
    /** @type {Map<string, {board: any, error: boolean, loading: boolean, again: boolean}>} */
    const cache = new Map();
    const open = new Set(); // 展开了详情的任务
    let to = "";
    let timer = null;
    /** 设置页：null 表示没打开。换会话或关闭时整个丢掉，迟到的结果写进旧对象，不影响现在的画面
     * @type {{sessionId: string, data: any, error: boolean, busy: boolean, test: any, seen: string} | null} */
    let settings = null;
    let saving = Promise.resolve(true); // 最近一次保存，不会失败，只会得到 false

    const keyOf = (sessionId) => {
        const s = Sessions.Get(sessionId);
        return `${s ? s.serverId : ""}:${sessionId}`;
    };

    async function call(sessionId, method, input, timeout) {
        const s = Sessions.Get(sessionId);
        const res = await Server.RpcAsync(RPC, method, Object.assign({ sessionID: sessionId }, input), { directory: s ? s.directory : undefined, timeout });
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

    // 主会话现在的模型，用来发现设置页开着时它被换了
    function leadKey(sessionId) {
        const own = Sessions.Get(sessionId);
        const s = (own && own.parentId && Sessions.Get(own.parentId)) || own;
        return s ? JSON.stringify([s.agent, s.providerId, s.modelId, s.variant]) : "";
    }

    async function loadSettings(st) {
        st.error = false;
        st.seen = leadKey(st.sessionId);
        changed.Fire();
        try {
            st.data = await call(st.sessionId, "settings");
        } catch (_) {
            st.error = true;
        }
        changed.Fire();
    }

    // 主会话换了模型：只更新“跟随主 agent”那一项，不碰可能正在保存的设置；旧的测试结果不再对应
    async function refreshLead(st) {
        const seen = (st.seen = leadKey(st.sessionId));
        if (!st.data.model) st.test = null;
        changed.Fire();
        try {
            const { lead } = await call(st.sessionId, "settings");
            if (st.seen === seen) st.data.lead = lead;
        } catch (_) {
            if (st.seen === seen) st.error = true;
        }
        changed.Fire();
    }

    // 选了就保存，保存期间控件不可用；没保存成功就读回服务端的值
    async function configure(st, model) {
        st.busy = true;
        st.test = null;
        st.data.model = model;
        changed.Fire();
        saving = act(st.sessionId, "configure", model ? { model } : {});
        if (!(await saving)) await loadSettings(st);
        st.busy = false;
        changed.Fire();
    }

    async function pickModel(st) {
        const LEAD = ":lead";
        const { model, models } = st.data;
        const key = (m) => `${m.providerID}/${m.id}`;
        const sorted = models.slice().sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
        const picked = await Dialog.SelectAsync({
            title: I18n.T("pickModel"),
            placeholder: I18n.T("searchModel"),
            value: model ? key(model) : LEAD,
            options: [{ value: LEAD, label: I18n.T("followLead") }].concat(
                sorted.map((m) => ({ value: key(m), label: m.name, description: m.name === m.id ? undefined : m.id, group: m.provider }))
            ),
        });
        if (!picked || st.busy) return;
        if (picked === LEAD) return configure(st, null);
        const next = models.find((m) => key(m) === picked);
        if (!next) return;
        // 新模型也有同名的思考级别就保留
        const variant = model && next.variants.includes(model.variant) ? model.variant : undefined;
        await configure(st, Object.assign({ providerID: next.providerID, id: next.id }, variant ? { variant } : {}));
    }

    async function test(st) {
        const mine = (st.test = { running: true });
        changed.Fire();
        let result;
        try {
            // 服务端自己限时 60 秒，这里多留一点
            result = await call(st.sessionId, "test", st.data.model ? { model: st.data.model } : {}, 75);
        } catch (err) {
            result = { ok: false, error: String((err && err.message) || "") };
        }
        if (st.test === mine) st.test = result; // 测试期间换了模型就不显示旧结果
        changed.Fire();
    }

    // 打开的是公告板，不停在上次没退出的设置页
    function showBoard() {
        settings = null;
        changed.Fire();
        Layout.OpenPanel("board");
    }

    Server.OnEvent(`rpc.${RPC}.changed`).Connect((event) => {
        const data = (event.data && event.data.data) || event.data || {};
        const s = Sessions.Routed();
        if (data.started && s && s.id === data.swarm) showBoard();
        soon();
    });
    Sessions.RoutedChanged.Connect((s) => {
        to = "";
        settings = null;
        if (s) load(s.id);
    });
    // 工蜂的忙闲和费用来自会话本身
    Sessions.Changed.Connect((s) => {
        if (settings && settings.data && settings.seen !== leadKey(settings.sessionId)) task.spawn(refreshLead, settings);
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
        settings: () => settings,
        async openSettings(sessionId) {
            const st = (settings = { sessionId, data: null, error: false, busy: false, test: null, seen: "" });
            changed.Fire();
            await saving; // 刚改完就关掉再打开时，等保存完再读，免得读到旧值
            await loadSettings(st);
        },
        closeSettings() {
            settings = null;
            changed.Fire();
        },
        reloadSettings: loadSettings,
        pickModel,
        setVariant: (st, variant) => configure(st, Object.assign({ providerID: st.data.model.providerID, id: st.data.model.id }, variant ? { variant } : {})),
        test,
        openSession: (id) => Tabs.Open({ sessionId: id }),
        reload: load,
        stop: (sessionId) => act(sessionId, "stop"),
        async send(sessionId) {
            const text = editor.Text().trim();
            if (!text) return;
            const sent = to === NOTICE ? await act(sessionId, "notice", { text }) : await act(sessionId, "post", to ? { text, to } : { text });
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
        run: showBoard,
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

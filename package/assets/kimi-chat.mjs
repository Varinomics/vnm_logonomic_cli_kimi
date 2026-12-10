import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Native_chat_projection, start_native_chat_endpoint } from "./session_chat_native_endpoint.mjs";

const max_state = 8 * 1024 * 1024;
const max_frame = 16 * 1024 * 1024;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const fresh = () => randomBytes(16).toString("hex");
const stable_id = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const unavailable = reason => ({ disposition: "unavailable", reason });
const rejected = reason => ({ disposition: "rejected", reason });
const features = [
    ...["text", "markdown", "reasoning", "tools", "resources", "input_text", "approval", "form"]
        .map(id => ({ id, available: true })),
    ...["image", "audio", "video", "file", "input_image", "input_audio", "input_file", "choice", "url", "widgets"]
        .map(id => ({ id, available: false, reason: "kimi_kap_route_not_exposed" })),
];

function native_boot(value)
{
    if (!object(value) || typeof value.origin !== "string" || typeof value.ws_url !== "string" ||
        typeof value.token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(value.token) ||
        typeof value.kimi_agent_protocol_version !== "string" || !/^1\.\d+\.\d+$/.test(value.kimi_agent_protocol_version))
    {
        throw new Error("kimi_kap_boot_invalid");
    }
    const origin = new URL(value.origin);
    const websocket = new URL(value.ws_url);
    if (origin.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(origin.hostname) ||
        !origin.port || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash ||
        websocket.protocol !== "ws:" || websocket.host !== origin.host || websocket.username || websocket.password ||
        websocket.pathname !== "/api/v1/ws" || websocket.search || websocket.hash)
    {
        throw new Error("kimi_kap_boot_origin_invalid");
    }
    return { origin: origin.origin, ws_url: websocket.href, token: value.token };
}

async function bounded_json(response)
{
    if (!response.body) throw new Error("kimi_kap_response_missing");
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            size += next.value.length;
            if (size > max_state) throw new Error("kimi_kap_response_capacity");
            chunks.push(next.value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

async function same_directory(left, right)
{
    if (typeof left !== "string" || typeof right !== "string" || !isAbsolute(left) || !isAbsolute(right)) return false;
    try {
        const [a, b] = await Promise.all([realpath(left), realpath(right)]);
        return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    }
    catch { return false; }
}

function native_state(item)
{
    return item.status === "running" ? "in_progress" : item.outcome === "interrupted" ? "cancelled" :
        item.outcome === "failed" ? "failed" : "completed";
}

function validate_item(item)
{
    if (!object(item) || typeof item.item_id !== "string" || !item.item_id ||
        !["running", "ended"].includes(item.status) ||
        !["user_message", "assistant_message", "reasoning", "tool_call", "notification", "system"].includes(item.type))
    {
        throw new Error("kimi_kap_item_invalid");
    }
    if (["user_message", "assistant_message", "reasoning"].includes(item.type) && typeof item.text !== "string") {
        throw new Error("kimi_kap_text_invalid");
    }
    if (item.type === "tool_call" && (typeof item.name !== "string" ||
        ["input_text", "output", "error", "note"].some(field => item[field] !== undefined && typeof item[field] !== "string")))
    {
        throw new Error("kimi_kap_tool_invalid");
    }
}

function content_records(turns, notices, projection)
{
    const records = [];
    for (const turn of [...turns.values()].sort((a, b) => a.ordinal - b.ordinal)) {
        for (const item of turn.items.values()) {
            const id = stable_id(turn.turn_id, item.item_id);
            const record = { id, message_id: id, turn_id: turn.turn_id, role: "assistant", phase: "unknown",
                revision: 1, state: native_state(item), kind: "text", label: "", text: "", tool_call_id: "", data: {} };
            const metadata = { ...item };
            delete metadata.text;
            if (item.type === "user_message" || item.type === "assistant_message" || item.type === "reasoning") {
                record.role = item.type === "user_message" ? "user" : "assistant";
                record.kind = item.type === "reasoning" ? "reasoning" : item.type === "user_message" ? "text" : "markdown";
                record.text = item.text;
            }
            else if (item.type === "tool_call") {
                record.kind = "tool_call";
                record.label = item.name;
                record.tool_call_id = item.item_id;
                record.text = item.input_text ?? "";
                delete metadata.input_text;
                delete metadata.output;
                projection.data(record, metadata);
                records.push(record);
                if (item.output !== undefined || item.error !== undefined || item.note !== undefined || item.media?.length) {
                    const result = { ...record, id: `${id}:result`, role: "tool", kind: "tool_result", text: item.output ?? "" };
                    delete result.data_resource;
                    projection.data(result, { error: item.error ?? null, note: item.note ?? null,
                        media: item.media ?? [], fields: item.fields ?? {} });
                    records.push(result);
                }
                continue;
            }
            else if (item.type === "notification") {
                record.role = "system";
                record.label = item.title;
                record.text = item.body;
                delete metadata.body;
            }
            else if (item.type === "system") {
                record.role = "system";
                record.label = item.kind;
                record.text = item.summary ?? item.error?.message ?? "";
                delete metadata.summary;
            }
            else throw new Error("kimi_kap_item_unsupported");
            if (typeof record.text !== "string") throw new Error("kimi_kap_item_invalid");
            projection.data(record, metadata);
            records.push(record);
        }
        // KAP can end a failed turn with its reason only in the header (for
        // example, a compaction the turn was awaiting). Keep that native
        // outcome separate from item state and from prompt admission receipts.
        if (turn.status === "ended" && (turn.outcome === "failed" || turn.error !== undefined)) {
            const id = `turn:${stable_id(turn.turn_id)}`;
            const header = { ...turn };
            delete header.items;
            records.push(projection.data({ id, message_id: id, turn_id: turn.turn_id, role: "system", phase: "unknown",
                revision: 1, state: native_state(turn), kind: "text", label: "Kimi turn", tool_call_id: "", data: {},
                text: turn.error?.message ?? (turn.outcome === "failed" ? "Kimi turn failed." : "Kimi reported a turn error.") },
            { native_turn: header }));
        }
    }
    for (const notice of notices) {
        records.push(projection.data({ id: notice.id, message_id: notice.id, turn_id: "", role: "system", phase: "unknown",
            revision: 1, state: notice.level === "error" ? "failed" : "completed", kind: "text", label: notice.title,
            text: notice.detail ?? "", tool_call_id: "", data: {} }, { level: notice.level, code: notice.code ?? null }));
    }
    return records;
}

function question_form(questions)
{
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > 4) throw new Error("kimi_kap_question_invalid");
    const properties = {};
    const ui_schema = {};
    questions.forEach((question, index) => {
        if (typeof question.id !== "string" || typeof question.question !== "string" || !Array.isArray(question.options) ||
            question.options.length < 2 || question.options.length > 4 ||
            question.options.some(option => typeof option.id !== "string" || typeof option.label !== "string"))
        {
            throw new Error("kimi_kap_question_invalid");
        }
        const choice = { type: "string", oneOf: question.options.map(option => ({ const: option.id, title: option.label,
            ...(option.description ? { description: option.description } : {}) })) };
        const selected = question.multi_select === true ?
            { type: "array", uniqueItems: true, items: choice } : choice;
        selected.title = question.multi_select === true ? "Options" : "Option";
        const fields = { selected };
        const ui = question.multi_select === true ? { selected: { "ui:widget": "checkboxes" } } : {};
        if (question.allow_other === true) {
            fields.other = { type: "string", title: question.other_label || "Other",
                description: question.other_description || (question.multi_select ? "Additional answer" : "Use instead of an option") };
        }
        properties[`q${index}`] = { type: "object", title: question.header || question.question,
            description: [question.header ? question.question : "", question.body ?? ""].filter(Boolean).join("\n"),
            additionalProperties: false, properties: fields };
        ui_schema[`q${index}`] = ui;
    });
    return { schema: { type: "object", additionalProperties: false, properties }, ui_schema, initial_value: {} };
}

function pending_requests(pending, projection)
{
    return [...pending.values()].map(event => {
        const request = { id: event.interaction_id, revision: 1, kind: event.kind === "approval" ? "approval" : "form",
            message_id: "", record_id: "",
            title: event.kind === "approval" ? event.request.tool_name : "Kimi question",
            prompt: event.kind === "approval" ? event.request.action : event.request.questions.map(item => item.question).join("\n"),
            response_available: true, data: {} };
        const data = event.kind === "approval" ? { decisions: [
            { id: "approved", label: "Approve once", value: "approved" },
            { id: "rejected", label: "Reject", value: "rejected" },
        ], detail: event.request } : { ...question_form(event.request.questions), native_questions: event.request.questions };
        return projection.data(request, data);
    });
}

function question_answer(questions, response)
{
    const keys = new Set(questions.map((_, index) => `q${index}`));
    if (!object(response) || Object.keys(response).some(key => !keys.has(key))) return undefined;
    const answers = {};
    for (let index = 0; index < questions.length; ++index) {
        const question = questions[index];
        const value = response[`q${index}`] ?? {};
        if (!object(value) || Object.keys(value).some(key => key !== "selected" && key !== "other")) return undefined;
        const valid = new Set(question.options.map(option => option.id));
        const other = value.other;
        if (other !== undefined && (question.allow_other !== true || typeof other !== "string")) return undefined;
        if (question.multi_select === true) {
            const selected = value.selected ?? [];
            if (!Array.isArray(selected) || selected.some(id => !valid.has(id)) || new Set(selected).size !== selected.length) return undefined;
            answers[question.id] = other !== undefined ? { kind: "multi_with_other", option_ids: selected, other_text: other } :
                selected.length ? { kind: "multi", option_ids: selected } : { kind: "skipped" };
        }
        else {
            if (value.selected !== undefined && (!valid.has(value.selected) || other !== undefined)) return undefined;
            answers[question.id] = other !== undefined ? { kind: "other", text: other } : value.selected !== undefined ?
                { kind: "single", option_id: value.selected } : { kind: "skipped" };
        }
    }
    return { kind: "question", answers };
}

/** Owns exactly one fresh native session for an explicitly selected web/json
 * launch. View operations never create, load, reconnect or replace a session. */
export async function start_kimi_chat({ child, registration_file, cwd, output = process.stdout,
    request_timeout_ms = 30000, startup_timeout_ms = 30000 })
{
    const turns = new Map();
    const pending = new Map();
    const pending_claims = new Set();
    const notices = [];
    const views = new Set();
    const lifetime = new AbortController();
    let boot;
    let session;
    let socket;
    let agent;
    let subscribed = false;
    let history = false;
    let history_more = false;
    let reason;
    let endpoint;
    let flush_queued = false;
    let stdout_buffer = "";
    let boot_seen = false;
    let resolve_boot;
    let reject_boot;
    const boot_ready = new Promise((resolve, reject) => { resolve_boot = resolve; reject_boot = reject; });
    // Both startup promises get a handler immediately; early native process
    // exit cannot become an unhandled rejection while endpoint creation awaits.
    boot_ready.catch(() => {});
    let resolve_ready;
    let reject_ready;
    const ready = new Promise((resolve, reject) => { resolve_ready = resolve; reject_ready = reject; });
    ready.catch(() => {});
    const is_ready = () => !reason && subscribed && history && agent !== undefined;
    const readiness = () => ({ features,
        input_available: is_ready() && !agent.missing_model,
        ...(!is_ready() || agent.missing_model ? { input_reason: agent?.missing_model ? "kimi_native_model_missing" : "kimi_kap_not_ready" } : {}) });
    const state = () => ({ ...readiness(), history_complete: history,
        history_coverage: history_more ? "retained_window" : "complete" });

    function retire(value)
    {
        if (reason) return;
        reason = value;
        lifetime.abort();
        reject_boot(new Error(value));
        reject_ready(new Error(value));
        for (const view of views) view.fail(value);
        views.clear();
        turns.clear();
        pending.clear();
        notices.length = 0;
        socket?.close();
    }

    function publish()
    {
        if (flush_queued || reason) return;
        flush_queued = true;
        queueMicrotask(() => {
            flush_queued = false;
            if (reason) return;
            try {
                let count = 0;
                const retained = [...turns.values()].map(turn => { count += turn.items.size; return { ...turn, items: [...turn.items.values()] }; });
                if (turns.size > 4096 || count > 8192 || pending.size > 128 || notices.length > 1024 ||
                    bytes([retained, [...pending.values()], notices]) > max_state)
                {
                    throw new Error("kimi_kap_retained_capacity");
                }
                for (const projection of views) {
                    projection.publish(content_records(turns, notices, projection), pending_requests(pending, projection), state());
                }
                if (is_ready()) resolve_ready();
            }
            catch { retire("kimi_kap_projection_unavailable"); }
        });
    }

    async function http(path, body)
    {
        if (reason) throw new Error(reason);
        const response = await fetch(`${boot.origin}/api/v1${path}`, {
            method: body === undefined ? "GET" : "POST", redirect: "error",
            headers: { Authorization: `Bearer ${boot.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(request_timeout_ms)]),
        });
        if ([401, 403, 429].includes(response.status)) {
            await response.body?.cancel();
            return { code: response.status };
        }
        const result = await bounded_json(response);
        if (!object(result) || !Number.isInteger(result.code)) throw new Error("kimi_kap_response_invalid");
        return result;
    }

    function refusal(result)
    {
        return [401, 403, 429, 40001, 40401, 40404, 40901, 40902, 40927, 40931, 41001, 41002].includes(result.code) ?
            rejected(`kimi_kap_rejected_${result.code}`) : { disposition: "uncertain", reason: "kimi_kap_outcome_unconfirmed" };
    }

    async function submit(payload, operation)
    {
        if (!state().input_available || operation.signal.aborted) return unavailable(reason || "kimi_kap_input_unavailable");
        if (!Array.isArray(payload.inputs) || !payload.inputs.length || payload.inputs.length > 128 ||
            payload.inputs.some(input => !object(input) || input.kind !== "text" || typeof input.text !== "string") ||
            payload.inputs.reduce((size, input) => size + Buffer.byteLength(input.text), 0) > 49152)
        {
            return rejected("kimi_kap_text_input_required");
        }
        operation.dispatched();
        const result = await http(`/sessions/${encodeURIComponent(session.id)}/prompts`, {
            prompt_id: payload.operation_id, content: payload.inputs.map(input => ({ type: "text", text: input.text })),
        });
        if (result.code !== 0) return refusal(result);
        if (result.data?.prompt_id !== payload.operation_id || !["running", "queued"].includes(result.data?.status)) {
            return { disposition: "uncertain", reason: "kimi_kap_prompt_receipt_invalid" };
        }
        return { disposition: "accepted", receipt: result.data.prompt_id, data: { status: result.data.status } };
    }

    async function respond(projection, payload, operation)
    {
        const projected = projection.requests.get(payload.request_id);
        const native = pending.get(payload.request_id);
        if (reason || operation.signal.aborted) return unavailable(reason || "kimi_kap_response_unavailable");
        if (!projected || projected.revision !== payload.revision || !native || pending_claims.has(payload.request_id)) {
            return rejected("kimi_kap_request_stale");
        }
        let body;
        if (payload.kind === "cancel") {
            body = native.kind === "approval" ? { kind: "approval", decision: "cancelled" } : { kind: "question", dismissed: true };
        }
        else if (payload.kind === "answer" && native.kind === "approval" && object(payload.response) &&
            Object.keys(payload.response).length === 1 && ["approved", "rejected"].includes(payload.response.decision))
        {
            body = { kind: "approval", decision: payload.response.decision };
        }
        else if (payload.kind === "answer" && native.kind === "question") {
            body = question_answer(native.request.questions, payload.response);
        }
        if (!body) return rejected("kimi_kap_response_invalid");
        pending_claims.add(payload.request_id);
        try {
            operation.dispatched();
            const result = await http(`/sessions/${encodeURIComponent(session.id)}/interactions/${encodeURIComponent(payload.request_id)}`, body);
            if (result.code !== 0) return refusal(result);
            const expected = body.kind === "approval" ? body.decision : body.dismissed ? "dismissed" : "answered";
            if (result.data?.outcome !== expected || typeof result.data?.ended_at !== "string" || !Number.isFinite(Date.parse(result.data.ended_at))) {
                return { disposition: "uncertain", reason: "kimi_kap_response_receipt_invalid" };
            }
            if (pending.get(payload.request_id) === native) {
                pending.delete(payload.request_id);
                publish();
            }
            return { disposition: "accepted", receipt: `${payload.request_id}:${result.data.ended_at}`,
                data: { outcome: result.data.outcome, ended_at: result.data.ended_at } };
        }
        finally { pending_claims.delete(payload.request_id); }
    }

    function reduce(frame)
    {
        if (frame.type === "ping") { socket.send(JSON.stringify({ type: "pong" })); return; }
        if (frame.type === "response") {
            if (frame.request_id !== subscribe_id) return;
            if (frame.code !== 0 || subscribed) throw new Error("kimi_kap_subscription_rejected");
            subscribed = true;
            publish();
            return;
        }
        if (frame.type === "session" && frame.session?.id === session.id) {
            if (["deleted", "archived"].includes(frame.change)) retire("kimi_kap_session_closed");
            else if (typeof frame.session.title === "string") session.title = frame.session.title;
            return;
        }
        // KAP broadcasts pending interactions for the entire owned session,
        // including subagents, independently of the content subscription.
        if (frame.session_id !== session.id || (frame.type !== "interaction" && frame.agent_id !== "main")) return;
        if (!subscribed) throw new Error("kimi_kap_event_before_subscription");
        if (frame.type === "turns") {
            if (history || !Array.isArray(frame.turns) || typeof frame.has_more !== "boolean") throw new Error("kimi_kap_history_invalid");
            for (const turn of frame.turns) {
                if (typeof turn.turn_id !== "string" || !Number.isSafeInteger(turn.ordinal) || !Array.isArray(turn.items) || turns.has(turn.turn_id)) {
                    throw new Error("kimi_kap_turn_invalid");
                }
                const items = new Map();
                for (const item of turn.items) {
                    validate_item(item);
                    if (typeof item.item_id !== "string" || items.has(item.item_id)) throw new Error("kimi_kap_item_invalid");
                    items.set(item.item_id, item);
                }
                turns.set(turn.turn_id, { ...turn, items });
            }
            history = true;
            history_more = frame.has_more;
        }
        else if (frame.type === "turns.failed") throw new Error("kimi_kap_history_unavailable");
        else if (frame.type === "agent") {
            if (frame.status === "ended") { retire("kimi_kap_agent_closed"); return; }
            if (!["idle", "running"].includes(frame.status)) throw new Error("kimi_kap_agent_invalid");
            agent = frame;
        }
        else if (frame.type === "interaction") {
            if (!["approval", "question"].includes(frame.kind) || typeof frame.interaction_id !== "string" || !object(frame.request)) {
                throw new Error("kimi_kap_interaction_invalid");
            }
            if (frame.status === "pending") {
                if (frame.kind === "question") question_form(frame.request.questions);
                else if (typeof frame.request.tool_name !== "string" || typeof frame.request.action !== "string") {
                    throw new Error("kimi_kap_approval_invalid");
                }
                pending.set(frame.interaction_id, frame);
            }
            else if (frame.status === "ended") pending.delete(frame.interaction_id);
            else throw new Error("kimi_kap_interaction_status_invalid");
        }
        else if (frame.type === "notice") {
            if (!history) throw new Error("kimi_kap_notice_before_history");
            notices.push({ ...frame, id: fresh() });
        }
        else if (["turn.started", "turn.ended"].includes(frame.type)) {
            if (!history || typeof frame.turn?.turn_id !== "string" || !Number.isSafeInteger(frame.turn.ordinal)) throw new Error("kimi_kap_turn_invalid");
            const prior = turns.get(frame.turn.turn_id);
            turns.set(frame.turn.turn_id, { ...frame.turn, items: prior?.items ?? new Map() });
        }
        else if (frame.type === "turn.updated") {
            const turn = turns.get(frame.turn_id);
            if (!turn) throw new Error("kimi_kap_turn_missing");
            if (frame.retry !== undefined) turn.retry = frame.retry;
            if (frame.step !== undefined) {
                turn.steps = [...(turn.steps ?? []).filter(step => step.index !== frame.step.index), frame.step];
            }
        }
        else if (["item.started", "item.ended", "item.updated", "item.delta", "item.removed"].includes(frame.type)) {
            const turn = turns.get(frame.turn_id);
            if (!turn) throw new Error("kimi_kap_turn_missing");
            if (frame.type === "item.started" || frame.type === "item.ended") {
                validate_item(frame.item);
                turn.items.set(frame.item.item_id, frame.item);
            }
            else if (frame.type === "item.removed") turn.items.delete(frame.item_id);
            else {
                const item = turn.items.get(frame.item_id);
                if (!item) throw new Error("kimi_kap_item_missing");
                if (frame.type === "item.updated") {
                    if (!object(frame.set) || Object.hasOwn(frame.set, "item_id") || Object.hasOwn(frame.set, "type")) throw new Error("kimi_kap_update_invalid");
                    const updated = { ...item, ...frame.set };
                    validate_item(updated);
                    turn.items.set(frame.item_id, updated);
                }
                else {
                    const fields = item.type === "tool_call" ? ["input_text", "output"] : ["text"];
                    if (!fields.includes(frame.field) || typeof frame.delta !== "string" ||
                        (item[frame.field] !== undefined && typeof item[frame.field] !== "string")) throw new Error("kimi_kap_delta_invalid");
                    item[frame.field] = (item[frame.field] ?? "") + frame.delta;
                }
            }
        }
        else if (frame.type === "turns.removed") {
            if (!Array.isArray(frame.turn_ids)) throw new Error("kimi_kap_removal_invalid");
            for (const id of frame.turn_ids) turns.delete(id);
        }
        // Context, goal, todo and background-task frames do not contain main
        // conversation blocks or pending-interaction response authority.
        else return;
        publish();
    }

    const subscribe_id = fresh();
    const on_stdout = chunk => {
        if (reason) return;
        stdout_buffer += chunk.toString("utf8");
        if (Buffer.byteLength(stdout_buffer) > 65536) { retire("kimi_kap_boot_capacity"); return; }
        const end = stdout_buffer.indexOf("\n");
        if (end < 0) return;
        try {
            if (boot_seen || stdout_buffer.slice(end + 1).trim()) throw new Error("kimi_kap_stdout_invalid");
            boot = native_boot(JSON.parse(stdout_buffer.slice(0, end)));
            stdout_buffer = "";
            boot_seen = true;
            resolve_boot();
        }
        catch { retire("kimi_kap_boot_invalid"); }
    };
    const on_exit = () => { retire("kimi_kap_process_closed"); void endpoint?.close(); };
    child.stdout.on("data", on_stdout);
    child.once("exit", on_exit);
    child.once("error", on_exit);
    const startup_timer = setTimeout(() => retire("kimi_kap_startup_timeout"), startup_timeout_ms);
    try {
        endpoint = await start_native_chat_endpoint({ registration_file,
            list: () => reason ? { available: false, reason } : { available: true,
                candidates: is_ready() ? [{ id: session.id, title: session.title || "Kimi chat" }] : [], cursor: "", more: false },
            open: (payload, _authority, emit, signal) => {
                if (!is_ready() || payload.conversation_id !== session.id || signal.aborted) {
                    return { result: { available: false, reason: reason || "kimi_kap_conversation_unavailable" } };
                }
                const projection = new Native_chat_projection(emit);
                views.add(projection);
                try { projection.publish(content_records(turns, notices, projection), pending_requests(pending, projection), state()); }
                catch { views.delete(projection); projection.close(); retire("kimi_kap_projection_unavailable");
                    return { result: { available: false, reason } }; }
                return { result: { available: true, stream_id: payload.stream_id, conversation_id: session.id,
                    title: session.title || "Kimi chat", ...readiness() },
                close: () => { views.delete(projection); projection.close(); },
                read_resource: request => projection.read_resource(request),
                submit, respond: (request, operation) => respond(projection, request, operation) };
            },
        });
        await boot_ready;
        const workspaces = await http("/workspaces");
        if (workspaces.code !== 0 || !Array.isArray(workspaces.data?.items) || workspaces.data.items.length > 4096) {
            throw new Error("kimi_kap_workspaces_unavailable");
        }
        const matches = [];
        for (const workspace of workspaces.data.items) {
            if (reason) throw new Error(reason);
            if (!workspace.host_id && await same_directory(workspace.root, cwd)) matches.push(workspace);
        }
        const preferred = matches.filter(workspace => workspace.kind === "managed");
        const candidates = preferred.length ? preferred : matches;
        if (candidates.length > 1) throw new Error("kimi_kap_workspace_ambiguous");
        const created = await http("/sessions", { workspace_root: cwd,
            ...(candidates.length ? { workspace_id: candidates[0].id } : {}) });
        if (created.code !== 0 || typeof created.data?.id !== "string" || !created.data.id ||
            !await same_directory(created.data.cwd, cwd)) throw new Error("kimi_kap_session_creation_unavailable");
        session = { id: created.data.id, title: created.data.title };
        socket = new WebSocket(boot.ws_url, [`kimi-code.bearer.${boot.token}`]);
        socket.addEventListener("open", () => {
            if (reason) { socket.close(); return; }
            socket.send(JSON.stringify({ type: "subscribe", request_id: subscribe_id, session_id: session.id, agent_ids: ["main"] }));
        });
        socket.addEventListener("message", event => {
            if (reason) return;
            try {
                if (typeof event.data !== "string" || Buffer.byteLength(event.data) > max_frame) throw new Error("kimi_kap_frame_capacity");
                const frame = JSON.parse(event.data);
                if (!object(frame)) throw new Error("kimi_kap_frame_invalid");
                reduce(frame);
            }
            catch { retire("kimi_kap_event_unavailable"); }
        });
        socket.addEventListener("error", () => retire("kimi_kap_transport_lost"));
        socket.addEventListener("close", () => retire("kimi_kap_transport_lost"));
        await ready;
        output.write("Kimi chat is ready. Select its conversation in Chat. Ctrl+C stops the native server.\n");
        return { close: async () => { retire("kimi_kap_owner_closed"); await endpoint.close(); },
            session_id: session.id };
    }
    catch (error) {
        retire("kimi_kap_startup_failed");
        await endpoint?.close();
        throw error;
    }
    finally { clearTimeout(startup_timer); }
}

async function main()
{
    const [registration_file, native, ...argv] = process.argv.slice(2);
    if (!registration_file || !isAbsolute(registration_file) || !native || !isAbsolute(native)) throw new Error("kimi_chat_arguments_invalid");
    const child = spawn(native, argv, { stdio: ["ignore", "pipe", "inherit"], shell: false });
    let runtime;
    for (const signal of ["SIGINT", "SIGTERM"]) {
        process.on(signal, () => { void runtime?.close(); child.kill(signal); });
    }
    child.once("exit", (code, signal) => { void runtime?.close(); process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1); });
    try {
        runtime = await start_kimi_chat({ child, registration_file, cwd: process.cwd() });
    }
    catch {
        child.kill("SIGTERM");
        process.stderr.write("Kimi chat could not establish the selected native session.\n");
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    main().catch(() => { process.stderr.write("Kimi chat launch failed.\n"); process.exitCode = 1; });
}

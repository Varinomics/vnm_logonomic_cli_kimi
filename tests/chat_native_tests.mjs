// Real HTTP/WebSocket KAP stand-in + shipped helper/SDK endpoint. An optional
// SDK driver crosses the packaged C++ adapter as a separate protocol gate.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { kap_fixture, item, turn } from "./support/kap_fixture.mjs";

const [package_directory, sdk_directory, driver, platform] = process.argv.slice(2);
const { start_kimi_chat } = await import(pathToFileURL(join(package_directory, "assets/kimi-chat.mjs")));
const { nonce, native_call, connect_native, package_host, chat_target, chat_view } =
    await import(pathToFileURL(join(sdk_directory, "tests/support/native_chat_client.mjs")));
const directory = await mkdtemp(join(tmpdir(), "kimi-kap-chat-"));
const registration_file = join(directory, "native-chat.json");
const fixture = await kap_fixture(directory);
const child = new EventEmitter();
child.stdout = new PassThrough();
const output = new PassThrough();
let terminal = "";
output.on("data", chunk => { terminal += chunk; });
const starting = start_kimi_chat({ child, registration_file, cwd: directory, output, request_timeout_ms: 1000 });
child.stdout.write(JSON.stringify(fixture.boot) + "\n");
const runtime = await starting;
const sockets = [];
const call = async (operation, payload) => (await native_call(registration_file, operation, payload)).result;
const rows = new Map();
const pending = new Map();
const ingest = frame => {
    if (frame.unavailable) return frame.unavailable;
    for (const change of frame.changes) {
        if (change.kind === "upsert") rows.set(change.record.id, change.record);
        if (change.kind === "remove") rows.delete(change.id);
        if (change.kind === "request_upsert") pending.set(change.request.id, change.request);
        if (change.kind === "request_remove") pending.delete(change.id);
    }
};
const open = async () => {
    const stream_id = nonce();
    const connection = await connect_native(registration_file, "chat-open", { stream_id, conversation_id: "owned-session" });
    sockets.push(connection.socket);
    const opened = (await connection.next()).result;
    assert.equal(opened.available, true, JSON.stringify(opened));
    // SDK open replies carry readiness; history belongs to observe batches.
    assert.deepEqual(Object.keys(opened).sort(),
        ["available", "conversation_id", "features", "input_available", "stream_id", "title"]);
    assert.equal(opened.input_available, true, JSON.stringify(opened));
    const initial = await connection.next();
    assert.equal(initial.state.history_complete, true, JSON.stringify(initial.state));
    assert.equal(initial.state.history_coverage, "complete", JSON.stringify(initial.state));
    ingest(initial);
    return { ...connection, stream_id };
};
const until = async (watch, predicate) => {
    while (!predicate()) assert.equal(ingest(await watch.next()), undefined);
};
let host;
try {
    assert(terminal.includes("Kimi chat is ready"));
    assert(!terminal.includes(fixture.boot.token), "ephemeral native bearer token never enters terminal output");
    assert.equal(runtime.session_id, "owned-session");
    assert.equal(fixture.sessions, 1);
    assert.equal(fixture.subscriptions, 1);
    assert.deepEqual((await call("chat-list", { cursor: "", limit: 32 })).candidates,
        [{ id: "owned-session", title: "Explicit Kimi chat" }]);
    assert.equal((await call("chat-open", { stream_id: nonce(), conversation_id: "stored-other-session" })).available, false);
    let watch = await open();
    const prompt = { stream_id: watch.stream_id, operation_id: nonce(), inputs: [{ kind: "text", text: "**original**\ninput" }] };
    assert.equal((await call("chat-submit", prompt)).disposition, "accepted");
    assert.deepEqual(fixture.requests.at(-1).body, { prompt_id: prompt.operation_id,
        content: [{ type: "text", text: "**original**\ninput" }] });
    const dispatch_count = fixture.requests.length;
    assert.equal((await call("chat-submit", prompt)).disposition, "accepted");
    assert.equal(fixture.requests.length, dispatch_count, "identical operation replays without native dispatch");
    assert.equal((await call("chat-submit", { ...prompt, operation_id: nonce(), inputs: [{ kind: "file", path: "/unselected", mime_type: "text/plain" }] })).disposition, "rejected");
    fixture.emit({ type: "turn.started", turn: turn() });
    fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("user", "user_message", { text: "**original**\ninput", prompt_ids: [prompt.operation_id], placement: "opener", origin: { kind: "user" }, attachments: [], skills: [] }) });
    fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("answer", "assistant_message", { status: "running", text: "# Native\n\n```mermaid\nflowchart LR\n A-->B\n```" }) });
    fixture.emit({ type: "item.delta", turn_id: "turn-1", item_id: "answer", field: "text", delta: "\n\n| A | B |\n| - | - |\n| 1 | 2 |" });
    fixture.emit({ type: "item.ended", turn_id: "turn-1", item: item("answer", "assistant_message", { text: "# Native\n\n```mermaid\nflowchart LR\n A-->B\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |" }) });
    await until(watch, () => [...rows.values()].some(row => row.text.includes("| 1 | 2 |") && row.state === "completed"));
    assert([...rows.values()].some(row => row.kind === "markdown" && row.text.includes("```mermaid")));
    fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("tool", "tool_call", { status: "running", name: "Bash", stage: "awaiting_approval", input: { command: "native operation" }, input_text: "{\"command\":\"native operation\"}", started_at: new Date().toISOString() }) });
    const approval = { type: "interaction", interaction_id: "approval", kind: "approval", status: "pending",
        tool_call_id: "tool", request: { tool_name: "Bash", action: "Run the requested operation?", tool_input_display: { command: "native operation" }, expires_at: new Date(Date.now() + 60000).toISOString() } };
    fixture.emit(approval);
    await until(watch, () => pending.has("approval"));
    const response = { stream_id: watch.stream_id, operation_id: nonce(), request_id: "approval", revision: pending.get("approval").revision, kind: "answer", response: { decision: "approved" } };
    assert.equal((await call("chat-respond", response)).disposition, "accepted");
    assert.deepEqual(fixture.requests.at(-1).body, { kind: "approval", decision: "approved" }, "once approval never widens native scope");
    await until(watch, () => !pending.has("approval"));
    assert.equal((await call("chat-respond", { ...response, operation_id: nonce() })).disposition, "rejected");
    fixture.emit({ type: "item.updated", turn_id: "turn-1", item_id: "tool", set: { stage: "executing", output: "partial " } });
    fixture.emit({ type: "item.delta", turn_id: "turn-1", item_id: "tool", field: "output", delta: "native output" });
    fixture.emit({ type: "item.ended", turn_id: "turn-1", item: item("tool", "tool_call", { name: "Bash", input: { command: "native operation" }, output: "partial native output", started_at: new Date().toISOString(), fields: { exit_code: 0 } }) });
    await until(watch, () => [...rows.values()].some(row => row.kind === "tool_result" && row.text === "partial native output" && row.state === "completed"));
    const questions = [{ id: "q_native", question: "Choose", options: [{ id: "first", label: "First" }, { id: "second", label: "Second" }], multi_select: true, allow_other: true },
        { id: "q_single", question: "Choose one", options: [{ id: "one", label: "One" }, { id: "two", label: "Two" }], allow_other: true }];
    fixture.emit({ type: "interaction", interaction_id: "question", kind: "question", status: "pending", request: { questions } });
    await until(watch, () => pending.has("question"));
    assert.equal(pending.get("question").kind, "form");
    assert.equal((await call("chat-respond", { stream_id: watch.stream_id, operation_id: nonce(), request_id: "question", revision: pending.get("question").revision,
        kind: "answer", response: { q0: { selected: ["second"], other: "native other" }, q1: { selected: "one" } } })).disposition, "accepted");
    assert.deepEqual(fixture.requests.at(-1).body, { kind: "question", answers: {
        q_native: { kind: "multi_with_other", option_ids: ["second"], other_text: "native other" }, q_single: { kind: "single", option_id: "one" } } });
    await until(watch, () => !pending.has("question"));
    fixture.emit({ ...approval, interaction_id: "withdrawn" });
    await until(watch, () => pending.has("withdrawn"));
    const stale = { ...response, operation_id: nonce(), request_id: "withdrawn", revision: pending.get("withdrawn").revision };
    fixture.emit({ ...approval, interaction_id: "withdrawn", status: "ended", outcome: "rejected", ended_at: new Date().toISOString() });
    await until(watch, () => !pending.has("withdrawn"));
    assert.equal((await call("chat-respond", stale)).disposition, "rejected");
    fixture.emit({ ...approval, agent_id: "child-agent", interaction_id: "child-approval" });
    await until(watch, () => pending.has("child-approval"));
    assert.equal((await call("chat-respond", { stream_id: watch.stream_id, operation_id: nonce(), request_id: "child-approval",
        revision: pending.get("child-approval").revision, kind: "cancel", response: {} })).disposition, "accepted");
    assert.deepEqual(fixture.requests.at(-1).body, { kind: "approval", decision: "cancelled" });
    await until(watch, () => !pending.has("child-approval"));
    fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("large", "tool_call", { name: "Read", input: { value: "x".repeat(20000) }, started_at: new Date().toISOString() }) });
    await until(watch, () => [...rows.values()].some(row => row.label === "Read"));
    const resource = [...rows.values()].find(row => row.label === "Read").data_resource;
    assert(resource);
    const resource_reply = await call("chat-resource", { stream_id: watch.stream_id, resource_id: resource.id, version: resource.version, offset: 0, max_bytes: 32768 });
    assert.equal(JSON.parse(Buffer.from(resource_reply.bytes_base64, "base64")).input.value.length, 20000);
    fixture.mode("rejected");
    assert.equal((await call("chat-submit", { ...prompt, operation_id: nonce() })).disposition, "rejected");
    fixture.mode("lost");
    const uncertain = { ...prompt, operation_id: nonce() };
    assert.equal((await call("chat-submit", uncertain)).disposition, "uncertain");
    const after_lost = fixture.requests.length;
    assert.equal((await call("chat-submit", uncertain)).disposition, "uncertain");
    assert.equal(fixture.requests.length, after_lost);
    fixture.mode("normal");

    // KAP ConversationTurnHeader/turn.ended owns outcome, end_reason and
    // error independently of items. Native kap.md documents a running turn
    // whose awaited compaction fails with the reason only in turn.error.
    // Oracle: MoonshotAI/kimi-code b2bed32848cd82257ab4142b8225a7ef4f5985e9,
    // packages/kap-server/src/protocol/conversation.ts and docs/kap.md.
    fixture.emit({ type: "turn.ended", turn: { ...turn(), status: "ended", outcome: "completed" } });
    fixture.emit({ type: "notice", level: "info", title: "Earlier native notice", detail: "Preserve this earlier notice." });
    await until(watch, () => [...rows.values()].some(row => row.text === "Preserve this earlier notice."));
    const prior_records = [...rows.values()].map(({ id, text, kind, state }) => ({ id, text, kind, state }));
    const failed_prompt = { ...prompt, operation_id: nonce(), inputs: [{ kind: "text", text: "Run the next turn" }] };
    assert.equal((await call("chat-submit", failed_prompt)).disposition, "accepted");
    const failed_turn = { ...turn("header-only-failure"), ordinal: 2 };
    const native_error = { code: "compaction_failed", message: "Native compaction failed before the turn could continue.", retryable: true };
    fixture.emit({ type: "turn.started", turn: failed_turn });
    fixture.emit({ type: "turn.ended", turn: { ...failed_turn, status: "ended", outcome: "failed", end_reason: "error",
        error: native_error, ended_at: new Date().toISOString() } });
    // No item or notice is emitted for this failed turn.
    await until(watch, () => [...rows.values()].some(row => row.turn_id === failed_turn.turn_id && row.state === "failed"));
    const failed_record = [...rows.values()].find(row => row.turn_id === failed_turn.turn_id);
    assert.equal(failed_record.role, "system");
    assert.equal(failed_record.text, native_error.message);
    assert.equal(failed_record.data.native_turn.status, "ended");
    assert.equal(failed_record.data.native_turn.outcome, "failed");
    assert.equal(failed_record.data.native_turn.end_reason, "error");
    assert.deepEqual(failed_record.data.native_turn.error, native_error);
    for (const prior of prior_records) {
        const current = rows.get(prior.id);
        assert.deepEqual({ id: current.id, text: current.text, kind: current.kind, state: current.state }, prior,
            "native item and earlier notice content/state survive the independent failed-turn record");
    }
    assert.equal((await call("chat-submit", failed_prompt)).disposition, "accepted", "later native failure does not relabel prompt admission");
    const continuation = { ...prompt, operation_id: nonce(), inputs: [{ kind: "text", text: "Continue in this same session" }] };
    assert.equal((await call("chat-submit", continuation)).disposition, "accepted");
    assert.equal(fixture.requests.at(-1).path, "/api/v1/sessions/owned-session/prompts");
    const continued_turn = { ...turn("continued-turn"), ordinal: 3 };
    fixture.emit({ type: "turn.started", turn: continued_turn });
    fixture.emit({ type: "item.started", turn_id: continued_turn.turn_id,
        item: item("continued-answer", "assistant_message", { status: "running", text: "Continued in the same native session." }) });
    fixture.emit({ type: "item.ended", turn_id: continued_turn.turn_id,
        item: item("continued-answer", "assistant_message", { text: "Continued in the same native session." }) });
    fixture.emit({ type: "turn.ended", turn: { ...continued_turn, status: "ended", outcome: "completed" } });
    await until(watch, () => [...rows.values()].some(row => row.text === "Continued in the same native session." && row.state === "completed"));
    assert.equal(fixture.sessions, 1);
    assert.equal(fixture.subscriptions, 1);

    watch.socket.destroy();
    rows.clear(); pending.clear();
    watch = await open();
    assert([...rows.values()].some(row => row.text.includes("```mermaid")), "close/reopen uses retained native event state");
    assert.equal(rows.get(failed_record.id).text, native_error.message, "reopen retains the same native failed-turn identity and reason");
    assert.equal(fixture.sessions, 1);
    assert.equal(fixture.subscriptions, 1);
    assert(fixture.requests.every(request => !request.path.includes("/turns")), "view open performs no native history request");

    if (driver) {
        host = await package_host(driver, package_directory, platform);
        const target = chat_target(registration_file, platform, directory, ["kimi", "web", "--port", "0", "--json"]);
        target.binding = { directory: dirname(registration_file) };
        const listed = await host.invoke("session-chat", 2, "list", { ...target, cursor: "", limit: 32 });
        assert.deepEqual(listed, { available: true,
            candidates: [{ id: "owned-session", title: "Explicit Kimi chat" }], cursor: "", more: false });
        const stream_id = nonce();
        const opened = await host.invoke("session-chat", 2, "open", { ...target, subscription_id: stream_id, conversation_id: "owned-session" });
        assert.equal(opened.available, true, JSON.stringify(opened));
        assert.equal(opened.stream_id, stream_id, JSON.stringify(opened));
        assert.equal(opened.conversation_id, "owned-session", JSON.stringify(opened));
        assert.equal(opened.input_available, true, JSON.stringify(opened));
        const view = chat_view(host, stream_id);
        let batch;
        do { batch = await view.observe(); } while (!view.records.has(failed_record.id));
        assert.equal(batch.history_complete, true, JSON.stringify(batch));
        assert.equal(batch.history_coverage, "complete", JSON.stringify(batch));
        assert([...view.records.values()].some(record => record.kind === "markdown" && record.text.includes("```mermaid")));
        assert([...view.records.values()].some(record => record.turn_id === failed_turn.turn_id && record.state === "failed" &&
            record.role === "system" && record.text === native_error.message), "header-only failure crosses the packaged adapter/SDK host");
        const packaged_prompt_id = nonce();
        const submitted = await host.invoke("session-chat", 2, "submit", { stream_id,
            operation_id: packaged_prompt_id, inputs: [{ kind: "text", text: "through packaged adapter" }] });
        assert.deepEqual(submitted, { disposition: "accepted", receipt: packaged_prompt_id, data: { status: "running" } });
        const packaged_turn = { ...turn("packaged-turn"), ordinal: 4 };
        fixture.emit({ type: "turn.started", turn: packaged_turn });
        fixture.emit({ type: "item.started", turn_id: packaged_turn.turn_id,
            item: item("packaged-tool", "tool_call", { name: "Bash", status: "running", stage: "awaiting_approval",
                input: { command: "native operation" }, started_at: new Date().toISOString() }) });
        fixture.emit({ ...approval, interaction_id: "packaged-approval", tool_call_id: "packaged-tool" });
        do { await view.observe(); } while (!view.requests.has("packaged-approval"));
        assert.equal(view.requests.get("packaged-approval").message_id, "");
        assert.equal(view.requests.get("packaged-approval").record_id, "");
        const approved = await host.invoke("session-chat", 2, "respond", { stream_id, operation_id: nonce(),
            request_id: "packaged-approval", revision: view.requests.get("packaged-approval").revision,
            kind: "answer", response: { decision: "approved" } });
        assert.equal(approved.disposition, "accepted", JSON.stringify(approved));
        assert.equal(approved.data.outcome, "approved");
        assert(Number.isFinite(Date.parse(approved.data.ended_at)));
        assert.equal(approved.receipt, `packaged-approval:${approved.data.ended_at}`);
        assert.deepEqual(fixture.requests.at(-1).body, { kind: "approval", decision: "approved" });
        fixture.emit({ type: "item.ended", turn_id: packaged_turn.turn_id,
            item: item("packaged-tool", "tool_call", { name: "Bash", input: { command: "native operation" },
                output: "packaged native result", started_at: new Date().toISOString() }) });
        fixture.emit({ type: "item.started", turn_id: packaged_turn.turn_id,
            item: item("packaged-question-tool", "tool_call", { name: "AskUserQuestion", status: "running",
                input: { questions }, started_at: new Date().toISOString() }) });
        fixture.emit({ type: "interaction", interaction_id: "packaged-question", kind: "question", status: "pending",
            tool_call_id: "packaged-question-tool", request: { questions } });
        do { await view.observe(); } while (!view.requests.has("packaged-question"));
        assert.equal(view.requests.get("packaged-question").message_id, "");
        assert.equal(view.requests.get("packaged-question").record_id, "");
        const answered = await host.invoke("session-chat", 2, "respond", { stream_id, operation_id: nonce(),
            request_id: "packaged-question", revision: view.requests.get("packaged-question").revision,
            kind: "answer", response: { q0: { selected: ["second"], other: "native other" }, q1: { selected: "one" } } });
        assert.equal(answered.disposition, "accepted", JSON.stringify(answered));
        assert.equal(answered.data.outcome, "answered");
        assert(Number.isFinite(Date.parse(answered.data.ended_at)));
        assert.equal(answered.receipt, `packaged-question:${answered.data.ended_at}`);
        assert.deepEqual(fixture.requests.at(-1).body, { kind: "question", answers: {
            q_native: { kind: "multi_with_other", option_ids: ["second"], other_text: "native other" },
            q_single: { kind: "single", option_id: "one" } } });
        fixture.emit({ type: "item.ended", turn_id: packaged_turn.turn_id,
            item: item("packaged-question-tool", "tool_call", { name: "AskUserQuestion", input: { questions },
                output: "native question answered", started_at: new Date().toISOString() }) });
        fixture.emit({ type: "turn.ended", turn: { ...packaged_turn, status: "ended", outcome: "completed" } });
        await host.invoke("session-chat", 2, "close", { stream_id });
        await host.close();
        host = undefined;
        assert.equal(fixture.sessions, 1);
    }

    fixture.disconnect();
    let unavailable;
    do { unavailable = ingest(await watch.next()); } while (!unavailable);
    assert.equal((await call("chat-list", { cursor: "", limit: 32 })).available, false);
    assert.equal((await call("chat-open", { stream_id: nonce(), conversation_id: "owned-session" })).available, false);
    assert.equal(fixture.subscriptions, 1, "transport loss does not reconnect or cold-load");
    assert.equal(fixture.sessions, 1);
}
finally {
    host?.kill();
    for (const socket of sockets) socket.destroy();
    await runtime.close();
    await fixture.close();
    await rm(directory, { recursive: true, force: true });
}

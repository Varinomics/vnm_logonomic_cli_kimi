// Native KAP fixture events are independent of the installed adapter/helper.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { kap_fixture, item, turn } from "./kap_fixture.mjs";

const configuration = JSON.parse(readFileSync(process.env.KIMI_CHAT_HOST_CONFIGURATION, "utf8"));
const record = value => appendFileSync(configuration.journal, JSON.stringify(value) + "\n");
const expected = configuration.expected;
const now = () => new Date().toISOString();
const fixture = await kap_fixture(process.cwd());
const answer_id = "host-answer";
let prompt_id;

record({ event: "started", pid: process.pid, native_session_id: "owned-session", argv: process.argv.slice(2) });
fixture.events.on("control", frame => record({ event: "control", frame }));
fixture.events.on("request", request => {
    record({ event: "request", ...request });
    queueMicrotask(() => {
        try {
            if (request.path.endsWith("/prompts")) {
                assert.equal(prompt_id, undefined);
                prompt_id = request.body.prompt_id;
                assert.deepEqual(request.body.content, [{ type: "text", text: expected.prompt }]);
                fixture.emit({ type: "agent", status: "running", compacting: false });
                fixture.emit({ type: "turn.started", turn: turn() });
                fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("host-user", "user_message", {
                    text: expected.prompt, prompt_ids: [prompt_id], placement: "opener", origin: { kind: "user" },
                    attachments: [], skills: [] }) });
                fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("host-thinking", "reasoning", {
                    text: "Native KAP reasoning" }) });
                const split = Math.floor(expected.assistant_text.length / 2);
                fixture.emit({ type: "item.started", turn_id: "turn-1", item: item(answer_id, "assistant_message", {
                    status: "running", text: expected.assistant_text.slice(0, split) }) });
                fixture.emit({ type: "item.delta", turn_id: "turn-1", item_id: answer_id, field: "text",
                    delta: expected.assistant_text.slice(split) });
                fixture.emit({ type: "item.started", turn_id: "turn-1", item: item("host-tool", "tool_call", {
                    status: "running", name: "Bash", stage: "awaiting_approval", input: { command: "native operation" },
                    input_text: '{"command":"native operation"}', started_at: now() }) });
                fixture.emit({ type: "interaction", interaction_id: "host-approval", kind: "approval", status: "pending",
                    tool_call_id: "host-tool", request: { tool_name: "Bash", action: "Run the requested operation?",
                        tool_input_display: { command: "native operation" } } });
            }
            else
            if (request.path.endsWith("/interactions/host-approval")) {
                assert.deepEqual(request.body, { kind: "approval", decision: "approved" });
                fixture.emit({ type: "item.ended", turn_id: "turn-1", item: item("host-tool", "tool_call", {
                    name: "Bash", input: { command: "native operation" }, output: "Native operation completed",
                    started_at: now(), fields: { exit_code: 0 } }) });
                fixture.emit({ type: "interaction", interaction_id: "host-question", kind: "question", status: "pending",
                    request: { questions: [{ id: "q_native", question: "Choose native options",
                        options: [{ id: "first", label: "First" }, { id: "second", label: "Second" }],
                        multi_select: true, allow_other: true }] } });
            }
            else
            if (request.path.endsWith("/interactions/host-question")) {
                assert.deepEqual(request.body, { kind: "question", answers: {
                    q_native: { kind: "multi_with_other", option_ids: ["second"], other_text: "native other" } } });
                fixture.emit({ type: "item.ended", turn_id: "turn-1", item: item(answer_id, "assistant_message", {
                    text: expected.assistant_text }) });
                fixture.emit({ type: "turn.ended", turn: { ...turn(), status: "ended", outcome: "completed", ended_at: now() } });
                fixture.emit({ type: "agent", status: "idle", compacting: false });
                record({ event: "completed", prompt_id });
            }
        }
        catch (error) {
            record({ event: "failure", message: error.message });
            process.exitCode = 1;
            void fixture.close();
        }
    });
});

for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
        record({ event: "signal", signal });
        void fixture.close().then(() => process.exit(signal === "SIGTERM" ? 143 : 130));
    });
}
process.once("exit", code => record({ event: "exit", code }));
process.stdout.write(JSON.stringify(fixture.boot) + "\n");

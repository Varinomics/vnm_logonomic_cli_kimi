// Deterministic KAP transport stand-in. This is not a stock Kimi executable.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";

const now = () => new Date().toISOString();
export const item = (id, type, extra = {}) => ({ item_id: id, type, status: "ended", outcome: "completed", created_at: now(), ...extra });
export const turn = (id = "turn-1") => ({ turn_id: id, ordinal: 1, kind: "agent", status: "running", started_at: now(), steps: [] });

function send(socket, value)
{
    const data = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(data.length < 126 ? 2 : data.length < 65536 ? 4 : 10);
    header[0] = 0x81;
    if (header.length === 2) header[1] = data.length;
    else if (header.length === 4) { header[1] = 126; header.writeUInt16BE(data.length, 2); }
    else { header[1] = 127; header.writeBigUInt64BE(BigInt(data.length), 2); }
    socket.write(Buffer.concat([header, data]));
}

export async function kap_fixture(cwd)
{
    const token = randomBytes(32).toString("base64url");
    const requests = [];
    const sockets = new Set();
    const events = new EventEmitter();
    let active;
    let sessions = 0;
    let subscriptions = 0;
    let response_mode = "normal";
    let held_response;
    const envelope = (response, data) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ code: 0, msg: "success", data, request_id: "fixture-request" }));
    };
    const server = createServer(async (request, response) => {
        assert.equal(request.headers.authorization, `Bearer ${token}`);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        requests.push({ path: request.url, body });
        events.emit("request", requests.at(-1));
        if (request.url === "/api/v1/workspaces" && request.method === "GET") {
            envelope(response, { items: [{ id: "managed-workspace", root: cwd, kind: "managed" }] });
        }
        else if (request.url === "/api/v1/sessions" && request.method === "POST") {
            ++sessions;
            assert.deepEqual(body, { workspace_root: cwd, workspace_id: "managed-workspace" });
            envelope(response, { id: "owned-session", cwd, title: "Explicit Kimi chat" });
        }
        else if (request.url === "/api/v1/sessions/owned-session/prompts") {
            if (response_mode === "rejected") {
                response.writeHead(200, { "Content-Type": "application/json" });
                response.end(JSON.stringify({ code: 40901 }));
            }
            else if (response_mode === "lost") response.destroy();
            else if (response_mode === "held") held_response = () => envelope(response, { prompt_id: body.prompt_id, status: "queued" });
            else envelope(response, { prompt_id: body.prompt_id, status: "running" });
        }
        else if (request.url.startsWith("/api/v1/sessions/owned-session/interactions/")) {
            const result = () => envelope(response, { outcome: body.kind === "approval" ? body.decision : body.dismissed ? "dismissed" : "answered", ended_at: now() });
            if (response_mode === "lost") response.destroy();
            else if (response_mode === "held") held_response = result;
            else result();
        }
        else { response.writeHead(404); response.end(); }
    });
    server.on("upgrade", (request, socket) => {
        assert.equal(request.url, "/api/v1/ws");
        assert.equal(request.headers["sec-websocket-protocol"], `kimi-code.bearer.${token}`);
        const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: kimi-code.bearer.${token}\r\n\r\n`);
        sockets.add(socket);
        active = socket;
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        let remaining = Buffer.alloc(0);
        socket.on("data", chunk => {
            remaining = Buffer.concat([remaining, chunk]);
            while (remaining.length >= 2) {
                const opcode = remaining[0] & 15;
                let size = remaining[1] & 127;
                let offset = 2;
                if (size === 126) { if (remaining.length < 4) return; size = remaining.readUInt16BE(2); offset = 4; }
                else if (size === 127) { if (remaining.length < 10) return; size = Number(remaining.readBigUInt64BE(2)); offset = 10; }
                assert(size <= 1024 * 1024);
                const masked = (remaining[1] & 128) !== 0;
                const mask = masked ? remaining.subarray(offset, offset + 4) : undefined;
                if (masked) offset += 4;
                if (remaining.length < offset + size) return;
                const data = Buffer.from(remaining.subarray(offset, offset + size));
                remaining = remaining.subarray(offset + size);
                if (mask) for (let index = 0; index < data.length; ++index) data[index] ^= mask[index % 4];
                if (opcode === 8) { socket.end(Buffer.from([0x88, 0x00])); return; }
                assert.equal(opcode, 1);
                const frame = JSON.parse(data.toString());
                events.emit("control", frame);
                if (frame.type === "subscribe") {
                    ++subscriptions;
                    assert.equal(frame.session_id, "owned-session");
                    assert.deepEqual(frame.agent_ids, ["main"]);
                    send(socket, { type: "response", request_id: frame.request_id, code: 0 });
                    emit({ type: "turns", turns: [], has_more: false });
                    emit({ type: "agent", status: "idle", compacting: false, plan_mode: false, swarm_mode: false, tower_mode: false });
                }
            }
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    function emit(frame) {
        assert(active && !active.destroyed);
        send(active, { session_id: "owned-session", agent_id: "main", event_created_at: now(), ...frame });
    }
    return {
        requests, events, emit,
        boot: { origin: `http://127.0.0.1:${server.address().port}`, ws_url: `ws://127.0.0.1:${server.address().port}/api/v1/ws`, token,
            kimi_agent_protocol_version: "1.0.0" },
        get sessions() { return sessions; }, get subscriptions() { return subscriptions; },
        mode(value) { response_mode = value; }, settle() { assert(held_response); held_response(); held_response = undefined; },
        disconnect() { active.destroy(); },
        async close() { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
    };
}

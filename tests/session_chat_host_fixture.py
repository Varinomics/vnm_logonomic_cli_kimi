"""Kimi's explicit KAP native API fixture for the actual Logonomic gate."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import sys


support = Path(sys.argv[sys.argv.index("--support-directory") + 1]).resolve(strict=True)
sys.path.insert(0, str(support))
from provider_chat_peer import assistant_text, Native_owner, parse_arguments, read_records, run_peer, selected_node


def main():
    options = parse_arguments("kimi")
    root = options.directory
    manifest = json.loads((options.package_directory / "logonomic-cli-addon.json").read_text())
    if manifest["package_id"] != "logonomic.cli.kimi":
        raise ValueError("Kimi's host fixture requires the exported Kimi package")
    for name in ("bin", "profile", "workspace"):
        (root / name).mkdir(mode=0o700)
    node = selected_node()
    runtime = Path(__file__).resolve().parent / "support/kimi_chat_host_runtime.mjs"
    launcher = root / "bin/kimi"
    launcher.write_text(f"#!{node}\n" +
        'const args = process.argv.slice(2);\n' +
        'if (JSON.stringify(args) === JSON.stringify(["web", "--help"])) {\n' +
        '    process.stdout.write("kimi web --port <port> --json\\n");\n' +
        '} else if (JSON.stringify(args) === JSON.stringify(["--version"])) {\n' +
        '    process.stdout.write("2.10.0\\n");\n' +
        '} else if (JSON.stringify(args) === JSON.stringify(["web", "--port", "0", "--json"])) {\n' +
        f'    void import({json.dumps(runtime.as_uri())});\n' +
        '} else { throw new Error("Unexpected explicit Kimi launch arguments"); }\n')
    launcher.chmod(0o700)
    expected = {"prompt": f"LOGONOMIC_PROVIDER_CHAT_INPUT_{options.fixture_id}",
        "assistant_text": assistant_text(options.fixture_id), "native_session_id": "owned-session",
        "interactions": [
            {"kind": "approval", "title": "Bash", "decision_id": "approved", "disposition": "accepted"},
            {"kind": "form", "title": "Kimi question", "disposition": "accepted", "fields": [
                {"label": "Second", "type": "checkbox", "value": True},
                {"label": "Other", "type": "text", "value": "native other"}]}]}
    journal = root / "native-events.jsonl"
    configuration = root / "configuration.json"
    configuration.write_text(json.dumps({"journal": str(journal), "expected": expected}) + "\n")
    owner = Native_owner(options, node, "kimi-chat.mjs", ("kimi-chat.mjs", "session_chat_native_endpoint.mjs"))

    def records():
        values = read_records(journal)
        if any(value.get("event") == "failure" for value in values):
            raise AssertionError("Kimi's native peer recorded a protocol failure")
        starts = [value for value in values if value.get("event") == "started"]
        assert len(starts) == 1 and starts[0]["native_session_id"] == "owned-session", starts
        assert starts[0]["argv"] == ["web", "--port", "0", "--json"], starts
        requests = [value for value in values if value.get("event") == "request"]
        assert sum(value["path"] == "/api/v1/sessions" for value in requests) == 1, requests
        assert sum(value["path"] == "/api/v1/workspaces" for value in requests) == 1, requests
        assert not any("/turns" in value["path"] for value in requests), requests
        controls = [value["frame"] for value in values if value.get("event") == "control"]
        assert len(controls) == 1 and controls[0]["type"] == "subscribe", controls
        assert controls[0]["session_id"] == "owned-session" and controls[0]["agent_ids"] == ["main"], controls
        return values, starts[0], requests

    def assert_scenario(request):
        values, started, requests = records()
        stage = request["stage"]
        if stage == "opened":
            owner.capture(started["pid"])
        elif stage == "native_loss":
            return owner.lose_native()
        elif stage in ("reopened", "complete"):
            owner.assert_live()
        elif stage != "retired":
            raise AssertionError("Unknown explicit Kimi checkpoint")
        prompts = [value for value in requests if value["path"].endswith("/prompts")]
        answers = [value for value in requests if "/interactions/" in value["path"]]
        expected_prompts = 1 if stage in ("reopened", "complete") else 0
        assert len(prompts) == expected_prompts, prompts
        if prompts:
            assert prompts[0]["body"]["content"] == [{"type": "text", "text": expected["prompt"]}], prompts
        if stage == "complete":
            assert [value["body"] for value in answers] == [
                {"kind": "approval", "decision": "approved"},
                {"kind": "question", "answers": {"q_native": {"kind": "multi_with_other",
                    "option_ids": ["second"], "other_text": "native other"}}}], answers
            assert sum(value.get("event") == "completed" for value in values) == 1, values
        else:
            assert not answers, answers
        return {"proof_kind": "native-api-fixture", "native_session_count": 1,
                "native_subscription_count": 1, "native_prompt_count": len(prompts),
                "native_interaction_count": len(answers), "owner": owner.evidence()}

    def finish(_request):
        values, _started, _requests = records()
        exits = [value for value in values if value.get("event") == "exit"]
        assert len(exits) == 1, exits
        return {**owner.assert_stopped(), "native_exit": exits[0],
                "native_signals": [value for value in values if value.get("event") == "signal"]}

    ready = {"scenario": "explicit_native_chat", "lifecycle": options.lifecycle,
        "launcher": {"runner_key": "direct", "script_body": shlex.quote(str(launcher)) + " web --port 0 --json",
            "environment": {"PATH": os.pathsep.join([str(root / "bin"), str(node.parent), "/usr/bin", "/bin"]),
                "KIMI_CODE_HOME": str(root / "profile"), "KIMI_CHAT_HOST_CONFIGURATION": str(configuration)}},
        "working_directory": str(root / "workspace"), "expected": expected}
    return run_peer("kimi", options, ready, assert_scenario, finish, owner.cleanup)


if __name__ == "__main__":
    raise SystemExit(main())

#include "kimi_chat.h"
#include "kimi_launcher.h"

#include <logonomic_cli_addon/host_simulator.h>
#include <logonomic_cli_addon/launcher_utilities.h>
#include <logonomic_cli_addon/package_source.h>

#include <algorithm>
#include <filesystem>

namespace kimi {
namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;

namespace {

bool explicit_chat_mode(const std::vector<std::string>& argv)
{
    if (argv.size() < 4 || !is_kimi_program(argv.front()) || argv[1] != "web") {
        return false;
    }
    bool json = false;
    bool ephemeral_port = false;
    bool no_open = false;
    for (std::size_t index = 2; index < argv.size(); ++index) {
        const auto& argument = argv[index];
        if (argument == "--json" && !json) json = true;
        else if (argument == "--no-open" && !no_open) no_open = true;
        else if (argument == "--port=0" && !ephemeral_port) ephemeral_port = true;
        else if (argument == "--port" && !ephemeral_port && index + 1 < argv.size() && argv[index + 1] == "0") {
            ephemeral_port = true;
            ++index;
        }
        else return false;
    }
    return json && ephemeral_port;
}

std::optional<fs::path> registration(const addon::Session_chat_target& target, addon::Invocation_context& context)
{
    if (context.cancel_requested() || !target.binding.is_object() || target.binding.as_object().size() != 1) {
        return std::nullopt;
    }
    const auto* value = target.binding.find("directory");
    if (!value || !value->is_string() || value->as_string().find('\0') != std::string::npos) {
        return std::nullopt;
    }
    const auto directory = addon::path_from_utf8(value->as_string());
    return directory.is_absolute() ? std::optional(directory / "native-chat.json") : std::nullopt;
}

} // namespace

void prepare_chat(const addon::Prepare_request& request, addon::Launch_patch& patch, addon::Invocation_context& context)
{
    if (!request.session_chat) return;
    patch.session_chat = addon::Session_chat_preparation{
        false, addon::Json_value::object(), "kimi_chat_requires_explicit_web_json_launch"};
    const auto invocation = addon::literal_launcher_invocation(request.launcher,
        request.launch_environment->platform_id, request.launcher_argv);
    if (request.launcher.runner_key != addon::k_runner_direct || !invocation || !explicit_chat_mode(invocation->argv)) {
        return;
    }
    for (const std::string_view asset : {"assets/kimi-chat.mjs", "assets/session_chat_native_endpoint.mjs"}) {
        if (std::find(request.declared_assets.begin(), request.declared_assets.end(), asset) == request.declared_assets.end()) {
            patch.session_chat->reason = "kimi_chat_assets_unavailable";
            return;
        }
    }
    const auto environment = addon::environment_pairs(request.launch_environment->effective_environment);
    const auto node = addon::resolve_program("node", environment, request.working_directory);
    const auto native = addon::resolve_program(invocation->argv.front(), environment, request.working_directory);
    if (!node || !native || !addon::native_image(*node)) {
        patch.session_chat->reason = "kimi_chat_runtime_unavailable";
        return;
    }
#ifdef _WIN32
    // Node's direct spawn does not execute batch-file launchers. Leave those
    // saved launchers unchanged; do not introduce a command interpreter.
    if (!addon::native_image(*native)) {
        patch.session_chat->reason = "kimi_chat_direct_executable_required";
        return;
    }
#endif
    const auto node_support = addon::probe({addon::path_to_utf8(*node), "--eval",
        "if (typeof WebSocket !== 'function' || typeof fetch !== 'function') process.exit(1); process.stdout.write('kap-client');"},
        environment, request.working_directory, 5000, context);
    const auto native_help = addon::probe({addon::path_to_utf8(*native), "web", "--help"},
        environment, request.working_directory, 10000, context);
    if (!node_support || node_support->output != "kap-client" || !native_help ||
        native_help->output.find("--json") == std::string::npos || native_help->output.find("--port") == std::string::npos)
    {
        patch.session_chat->reason = "kimi_chat_kap_entrypoint_unavailable";
        return;
    }
    const auto own_environment = addon::current_process_environment();
    const auto scratch = addon::path_from_utf8(addon::environment_value(own_environment, "LOGONOMIC_ADDON_SCRATCH_DIR"));
    if (!scratch.is_absolute()) {
        patch.session_chat->reason = "kimi_chat_custody_unavailable";
        return;
    }
    const auto directory = scratch / ("kimi-chat-" + addon::random_nonce_hex());
    std::error_code error;
    if (!fs::create_directory(directory, error)) {
        patch.session_chat->reason = "kimi_chat_directory_unavailable";
        return;
    }
    fs::permissions(directory, fs::perms::owner_all, fs::perm_options::replace, error);
    if (error) {
        fs::remove(directory, error);
        patch.session_chat->reason = "kimi_chat_directory_unavailable";
        return;
    }
    auto candidate = patch;
    candidate.argv = std::vector<std::string>{addon::path_to_utf8(*node), "{{asset:assets/kimi-chat.mjs}}",
        addon::path_to_utf8(directory / "native-chat.json"), addon::path_to_utf8(*native)};
    candidate.argv->insert(candidate.argv->end(), invocation->argv.begin() + 1, invocation->argv.end());
    auto binding = addon::Json_value::object();
    binding.set("directory", addon::Json_value(addon::path_to_utf8(directory)));
    candidate.session_chat = addon::Session_chat_preparation{true, std::move(binding), {}};
    addon::Contract_failure failure;
    // The request carries the host-admitted managed assets. The host checks
    // its custody index again before materializing the proposed argv.
    if (context.cancel_requested() ||
        !addon::validate_launch_patch(candidate, request.declared_assets, request.declared_assets, &failure))
    {
        fs::remove(directory, error);
        patch.session_chat->reason = "kimi_chat_launch_invalid";
        return;
    }
    patch = std::move(candidate);
}

Chat_provider::Chat_provider() : m_native(registration) {}
void Chat_provider::handle(addon::Invocation_context& context) { m_native.handle(context); }

} // namespace kimi

#include "kimi_accounts.h"
#include "kimi_preparation.h"

#include <logonomic_cli_addon_test/invocation_context.h>
#include <logonomic_cli_addon/launch_preparation.h>
#include <logonomic_cli_addon/package_source.h>

#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
namespace addon = logonomic::cli_addon;
namespace fs = std::filesystem;

void require(bool condition, const char* message)
{
    if (!condition) throw std::runtime_error(message);
}

class Scratch_environment
{
public:
    explicit Scratch_environment(const std::string& value)
    {
        if (const auto* existing = std::getenv("LOGONOMIC_ADDON_SCRATCH_DIR")) m_previous = existing;
        set(value.c_str());
    }
    ~Scratch_environment() { set(m_previous ? m_previous->c_str() : nullptr); }
private:
    static void set(const char* value)
    {
#ifdef _WIN32
        _putenv_s("LOGONOMIC_ADDON_SCRATCH_DIR", value ? value : "");
#else
        if (value) setenv("LOGONOMIC_ADDON_SCRATCH_DIR", value, 1);
        else unsetenv("LOGONOMIC_ADDON_SCRATCH_DIR");
#endif
    }
    std::optional<std::string> m_previous;
};

void explicit_launch(const char* executable)
{
    const auto root = fs::temp_directory_path() / ("kimi-chat-preparation-" + addon::random_nonce_hex());
    fs::create_directories(root / "selected");
    struct Cleanup { fs::path path; ~Cleanup() { std::error_code error; fs::remove_all(path, error); } } cleanup{root};
    const auto directory = fs::canonical(root);
    Scratch_environment scratch(addon::path_to_utf8(directory));
#ifdef _WIN32
    const auto program = directory / "kimi.exe";
    const auto node = directory / "node.exe";
    const std::string platform = "windows-x86_64";
#else
    const auto program = directory / "kimi";
    const auto node = directory / "node";
    const std::string platform = "linux-x86_64";
#endif
    fs::copy_file(fs::absolute(executable), program);
    fs::copy_file(fs::absolute(executable), node);
    addon::Prepare_request request;
    request.launcher.runner_key = addon::k_runner_direct;
    request.working_directory = addon::path_to_utf8(directory);
    request.declared_assets = {"assets/kimi-chat.mjs", "assets/session_chat_native_endpoint.mjs"};
    request.session_chat = addon::Session_chat_offer{};
    const auto profile = addon::path_to_utf8(directory / "selected");
    request.account_context = addon::Account_context{2, kimi::account_key(directory / "selected"), profile};
    addon::Launch_environment environment;
    environment.platform_id = platform;
    environment.effective_environment.set("PATH", addon::Json_value(addon::path_to_utf8(directory)));
    environment.effective_environment.set("KIMI_CODE_HOME", addon::Json_value(profile));
    for (const auto* name : {"SystemRoot", "WINDIR"}) {
        if (const auto* value = std::getenv(name)) environment.effective_environment.set(name, addon::Json_value(value));
    }
    request.launch_environment = environment;
    const auto prepare = [&](const std::vector<std::string>& arguments, bool expected) {
        request.launcher_argv = {addon::path_to_utf8(program)};
        request.launcher_argv.insert(request.launcher_argv.end(), arguments.begin(), arguments.end());
        request.launcher.script_body = '"' + addon::path_to_utf8(program) + '"';
        for (const auto& argument : arguments) request.launcher.script_body += " " + argument;
        addon::test::Throwing_invocation_context context;
        context.m_request = {"prepare", {"launch-preparation", 3}, "prepare", addon::encode_prepare_request(request, 3)};
        kimi::handle_preparation(context);
        addon::Contract_failure failure;
        const auto result = context.m_result ? addon::decode_launch_patch(*context.m_result, &failure, 3) : std::nullopt;
        require(result && result->session_chat && result->session_chat->available == expected,
            "only the explicit supported web/json launch gains chat");
        require(result->set.empty() && result->unset.empty() && result->working_directory == addon::Working_directory_patch::INHERIT &&
            result->account_context && result->account_context->adapter_account_key == request.account_context->adapter_account_key &&
            result->account_context->profile_path == profile, "account, cwd and effective environment remain caller-owned");
        require(addon::validate_launch_patch(*result, request.declared_assets, request.declared_assets, &failure),
            "prepared chat satisfies shared launch policy with its admitted indexed assets");
        if (!expected) { require(!result->argv, "unsupported or ordinary launcher remains unchanged"); return; }
        require(result->argv && result->argv->size() == arguments.size() + 4 &&
            result->argv->at(0) == addon::path_to_utf8(node) && result->argv->at(1) == "{{asset:assets/kimi-chat.mjs}}" &&
            result->argv->at(3) == addon::path_to_utf8(program), "managed bridge wraps exactly the selected native program");
        require(std::vector<std::string>(result->argv->begin() + 4, result->argv->end()) == arguments,
            "native web options are preserved exactly");
        const auto* binding = result->session_chat->binding.find("directory");
        require(binding && binding->is_string() && fs::is_directory(addon::path_from_utf8(binding->as_string())) &&
            result->argv->at(2) == addon::path_to_utf8(addon::path_from_utf8(binding->as_string()) / "native-chat.json"),
            "private launch binding owns the registration path");
    };
    prepare({"web", "--port", "0", "--json"}, true);
    prepare({"web", "--json", "--port=0", "--no-open"}, true);
    for (const auto& arguments : std::vector<std::vector<std::string>>{
            {}, {"web"}, {"web", "--json"}, {"web", "--port", "5494", "--json"},
            {"web", "--port", "0", "--json", "--host", "0.0.0.0"},
            {"web", "--port", "0", "--json", "--dangerous-bypass-auth"},
            {"web", "--port", "0", "--json", "--remote-control"},
            {"--model", "selected-model", "web", "--port", "0", "--json"},
            {"web", "--port", "0", "--json", "--json"}})
    {
        prepare(arguments, false);
    }
    request.declared_assets.pop_back();
    prepare({"web", "--port", "0", "--json"}, false);
    request.declared_assets.push_back("assets/session_chat_native_endpoint.mjs");
    request.launch_environment->effective_environment.set("KIMI_CHAT_TEST_NO_KAP", addon::Json_value("1"));
    prepare({"web", "--port", "0", "--json"}, false);
}
} // namespace

int main(int argc, char** argv)
{
    if (argc == 3 && std::string(argv[1]) == "--eval") { std::cout << "kap-client"; return 0; }
    if (argc == 3 && std::string(argv[1]) == "web" && std::string(argv[2]) == "--help") {
        std::cout << (std::getenv("KIMI_CHAT_TEST_NO_KAP") ? "Web UI" : "--port <port>\n--json\n");
        return 0;
    }
    try { explicit_launch(argv[0]); return 0; }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}

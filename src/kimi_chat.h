#pragma once

#include <logonomic_cli_addon/launch_preparation.h>
#include <logonomic_cli_addon/session_chat_native_bridge.h>

namespace kimi {

void prepare_chat(const logonomic::cli_addon::Prepare_request& request,
    logonomic::cli_addon::Launch_patch& patch, logonomic::cli_addon::Invocation_context& context);

class Chat_provider
{
public:
    Chat_provider();
    void handle(logonomic::cli_addon::Invocation_context& context);

private:
    logonomic::cli_addon::Session_chat_native_bridge m_native;
};

} // namespace kimi

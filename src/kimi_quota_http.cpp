#include "kimi_quota_http.h"

#include "logonomic_cli_addon/bounded_https.h"

namespace kimi {

std::optional<std::string> get_managed_quota(
    std::string_view host,
    std::string_view bearer,
    std::chrono::steady_clock::time_point deadline)
{
    constexpr std::string_view headers[] = {"Accept: application/json"};
    return logonomic::cli_addon::bounded_https_get({
        .host               = host,
        .path               = "/coding/v1/usages",
        .bearer             = bearer,
        .user_agent         = "Logonomic/KimiQuota",
        .headers            = headers,
        .max_response_bytes = 256 * 1024,
        .deadline           = deadline});
}

} // namespace kimi

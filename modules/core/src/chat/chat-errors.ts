import { defineErrors } from "../shared/domain-error.js";

export const ChatErrors = defineErrors({
    NOT_ENABLED: "conflict",
    INVALID_CHAT_TEXT: "invalid",
    CHAT_TEXT_TOO_LONG: "invalid",
    CHAT_REQUIREMENTS_NOT_MET: "forbidden",
    CHAT_RATE_LIMITED: "conflict",
    INVALID_RECIPIENT: "invalid",
    UNKNOWN_BASE: "invalid",
    WRONG_WORLD: "conflict",
    CANNOT_MESSAGE: "conflict",
});

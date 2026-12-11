import { defineErrors } from "../shared/domain-error.js";

export const EventErrors = defineErrors({
    UNKNOWN_EVENT: "not_found",
    UNKNOWN_EVENT_TEMPLATE: "invalid",
    UNKNOWN_TIER: "invalid",
    INVALID_EVENT_WINDOW: "invalid",
    INVALID_EVENT_SCHEDULE: "invalid",
    INVALID_EVENT_CHOICE: "invalid",
    EVENT_NOT_STARTED: "conflict",
    EVENT_CLOSED: "conflict",
    EVENT_STARTED: "conflict",
    TIER_NOT_REACHED: "conflict",
    ALREADY_CLAIMED: "conflict",
});

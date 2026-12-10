import { defineErrors } from "../shared/domain-error.js";

export const AllianceAnnouncementErrors = defineErrors({
    INVALID_ANNOUNCEMENT_TEXT: "invalid",
    ANNOUNCEMENT_TOO_LONG: "invalid",
    ANNOUNCEMENT_RATE_LIMITED: "rate_limited",
});

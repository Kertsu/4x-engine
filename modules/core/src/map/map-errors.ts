import { defineErrors } from "../shared/domain-error.js";

export const MapErrors = defineErrors({
    MAP_FULL: "conflict",
    DIFFERENT_MAP: "conflict",
    INVALID_VIEWPORT: "invalid",
    VIEWPORT_TOO_LARGE: "invalid",
});

import { defineErrors } from "../shared/domain-error.js";

/** Codes of the live socket's connect. */
export const LiveErrors = defineErrors({
    /** A connect without a bearer header sent more than one ticket: a client sends one. */
    TOO_MANY_TICKETS: "invalid",
    /** A connect that wasn't upgraded to a WebSocket. Its ticket still works. */
    WEBSOCKET_REQUIRED: "upgrade_required",
});

import { DomainError, defineErrors } from "../shared/domain-error.js";

export const TransferErrors = defineErrors({
    TRANSFERS_NOT_ALLOWED: "forbidden",
    TOO_MANY_TRANSFERS: "conflict",
    TRANSFER_TOO_LARGE: "invalid",
    NOT_SAME_ALLIANCE: "conflict",
    CANNOT_TRANSFER_TO_SELF: "invalid",
    INVALID_TRANSFER_RESOURCES: "invalid",
    RESOURCE_NOT_TRANSFERABLE: "invalid",
});

/**
 * `RECEIVER_INTAKE_REACHED`: more would arrive than the receiver may still receive today, which is
 * `intakeLeft`. Only its allies get this answer, and they see the same number in their roster.
 */
export class ReceiverIntakeReached extends DomainError {
    constructor(readonly intakeLeft: number) {
        super(
            "RECEIVER_INTAKE_REACHED",
            "conflict",
            `the receiver may receive ${intakeLeft} more today`,
            { intakeLeft }
        );
    }
}

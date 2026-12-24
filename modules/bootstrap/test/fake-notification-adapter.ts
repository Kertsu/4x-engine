import type {
    NotificationAdapter,
    NotificationMessage,
    NotificationSendResult,
    NotificationTarget,
} from "@4x-engine/core";

export type FakeSend = {
    message: NotificationMessage;
    targets: ReadonlyArray<NotificationTarget>;
};

/**
 * Keeps what it is asked to send, in memory only. A test can make the next sends fail, hold them
 * until it lets them go, or report tokens as dead.
 */
export class FakeNotificationAdapter implements NotificationAdapter {
    /** Every send that went through, in order. */
    readonly sent: Array<FakeSend> = [];
    /** Every send that started, also one that failed or is held. */
    readonly started: Array<FakeSend> = [];
    /** How many of the next sends fail. */
    failures = 0;
    /** Which messages fail, besides those. */
    fails: (message: NotificationMessage) => boolean = () => false;
    deadTokens: Array<string> = [];
    private held: Promise<void> | null = null;
    private release: (() => void) | null = null;

    async send(
        message: NotificationMessage,
        targets: ReadonlyArray<NotificationTarget>,
        _signal: AbortSignal
    ): Promise<NotificationSendResult> {
        const send = { message, targets };
        this.started.push(send);
        await this.held;
        if (this.fails(message)) {
            throw new Error("the push service refuses the message");
        }
        if (this.failures > 0) {
            this.failures -= 1;
            throw new Error("the push service is down");
        }

        this.sent.push(send);
        return {
            deadTokens: this.deadTokens.filter((token) =>
                targets.some((target) => target.token === token)
            ),
        };
    }

    /** Holds every send from now on until `letGo`. */
    hold(): void {
        const { promise, resolve } = Promise.withResolvers<void>();
        this.held = promise;
        this.release = resolve;
    }

    letGo(): void {
        this.release?.();
        this.held = null;
        this.release = null;
    }
}

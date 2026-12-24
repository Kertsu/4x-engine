import type { DevicePlatform } from "./notification-device.js";
import type { NotificationData, NotificationTrigger } from "./notification.js";

/** A push as the adapter sends it: data only, which the client puts into words. */
export type NotificationMessage = {
    /** The same for every try of one push, so a client can drop a second copy. */
    id: string;
    type: NotificationTrigger;
    baseId: string;
    worldId: string;
    data: NotificationData;
    /**
     * When this version of its key was asked for, by the server that wrote it. Of two pushes of
     * one key that arrive out of order, the later one says what holds.
     */
    createdAt: Date;
};

/** A device to send to. `token` is a secret: never put it in a log or an error. */
export type NotificationTarget = { deviceId: string; platform: DevicePlatform; token: string };

export type NotificationSendResult = {
    /** The tokens the push service says will never work again; their devices are forgotten. */
    deadTokens: ReadonlyArray<string>;
};

/**
 * Sends pushes through a push service such as FCM. The server has a loop that sends only when it
 * has an adapter.
 */
export type NotificationAdapter = {
    /**
     * Sends `message` to every target. Resolves once the service has taken it for each target it
     * didn't refuse for good. Rejects when a later try may work, for any target: the dispatcher
     * then sends it again later, to every target. An adapter may leave out a target that the service
     * wants fewer messages for, when another one took it. Its error must hold no token. `signal` is
     * aborted when the send has taken too long: the dispatcher counts it as failed then, whatever
     * the adapter does, and what it does later changes nothing. One that goes on may be sent twice.
     */
    send(
        message: NotificationMessage,
        targets: ReadonlyArray<NotificationTarget>,
        signal: AbortSignal
    ): Promise<NotificationSendResult>;
};

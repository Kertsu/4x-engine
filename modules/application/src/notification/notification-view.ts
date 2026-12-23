import type { DevicePlatform, NotificationTrigger } from "@4x-engine/core";

/** A trigger the pack enables, as one base gets it. */
export type NotificationTriggerView = {
    trigger: NotificationTrigger;
    /** Whether the base gets it. */
    enabled: boolean;
    /** Whether the player may turn it off. */
    playerCanDisable: boolean;
};

/** What a base gets pushed: every trigger the pack enables, in the engine's order. */
export type NotificationSettingsView = { triggers: Array<NotificationTriggerView> };

/** A registered device, without its token, which is never sent back. */
export type DeviceView = {
    deviceId: string;
    platform: DevicePlatform;
    /** ISO time. */
    registeredAt: string;
};

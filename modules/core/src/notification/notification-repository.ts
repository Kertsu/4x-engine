import type { NotificationDevice } from "./notification-device.js";

export type NotificationRepository = {
    /** The triggers a player turned off for the base; empty when they never changed any. */
    findDisabledTriggers(baseId: string): Promise<ReadonlyArray<string>>;
    /** Replaces the triggers turned off for the base. */
    saveDisabledTriggers(baseId: string, disabled: ReadonlyArray<string>, at: Date): Promise<void>;
    /**
     * Saves the device in place of the account's device of the same id. A token belongs to one
     * device: the device that had it before, of this account or another, is forgotten. Then
     * forgets the account's devices past `keep`, those registered longest ago first. The caller
     * holds the account's lock (`accounts.lockForSessions`), so the account's devices take turns.
     */
    registerDevice(device: NotificationDevice, keep: number): Promise<void>;
    /** Forgets the account's device. Returns whether it had one of that id. */
    deleteDevice(accountId: string, deviceId: string): Promise<boolean>;
    /**
     * Forgets what the bases' player set, when their account is deleted. The caller holds the
     * bases' locks, so settings being saved for one are committed, or wait for the caller.
     */
    deleteByBases(baseIds: ReadonlyArray<string>): Promise<void>;
};

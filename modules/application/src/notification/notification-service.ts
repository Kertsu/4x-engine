import {
    enabledNotificationTriggers,
    MAX_DEVICES_PER_ACCOUNT,
    notificationSettingsOf,
    requireDisablable,
    SessionRevoked,
    wantsNotification,
    type Clock,
    type ContentPack,
    type DevicePlatform,
    type NotificationTrigger,
    type UnitOfWork,
    type VerifiedAccess,
} from "@4x-engine/core";

import type { PlayerActions } from "../action/player-actions.js";
import { requireOwnedBase } from "../base/base-settlement.js";
import type { DeviceView, NotificationSettingsView } from "./notification-view.js";

/** A device as its client registers it. */
export type DeviceRegistration = { platform: DevicePlatform; token: string };

/** Responsible for what players set about their pushes: which triggers, and on which devices. */
export class NotificationService {
    constructor(
        private readonly pack: ContentPack,
        private readonly clock: Clock,
        private readonly unitOfWork: UnitOfWork,
        private readonly actions: PlayerActions
    ) {}

    /** What the base gets pushed. Throws `NOT_FOUND` for a base the account doesn't own. */
    settings(accountId: string, baseId: string): Promise<NotificationSettingsView> {
        return this.unitOfWork.run(async ({ bases, notifications }) => {
            requireOwnedBase(await bases.findIdentity(baseId), accountId);

            return this.viewOf(await notifications.findDisabledTriggers(baseId));
        });
    }

    /**
     * Turns off `disabled` for the base, and every other trigger on. Throws `NOT_FOUND` for a base
     * the account doesn't own, and `NOTIFICATION_NOT_DISABLABLE` for a trigger the pack doesn't
     * enable or doesn't let players turn off.
     */
    setDisabled(
        accountId: string,
        baseId: string,
        disabled: ReadonlyArray<NotificationTrigger>
    ): Promise<NotificationSettingsView> {
        return this.actions.runForResult(accountId, baseId, async ({ bases, notifications }) => {
            requireOwnedBase(await bases.findIdentity(baseId), accountId);
            requireDisablable(this.pack, disabled);

            const unique = [...new Set(disabled)];
            await notifications.saveDisabledTriggers(baseId, unique, this.clock.now());
            return this.viewOf(unique);
        });
    }

    /**
     * Registers the caller's device, which gets the account's pushes while the caller's session
     * lasts. Sent again after a sign-in, it moves to the new session. A token another device had,
     * also one of another account, is this device's from now on. Past MAX_DEVICES_PER_ACCOUNT, the
     * account forgets the device registered longest ago.
     *
     * Throws `SESSION_REVOKED` when the caller's session ended while this waited for it or its
     * account, as by a logout, a ban or the account's deletion: such a request takes no other
     * device's token.
     */
    registerDevice(
        { accountId, sessionId }: VerifiedAccess,
        deviceId: string,
        { platform, token }: DeviceRegistration
    ): Promise<DeviceView> {
        return this.actions.run<DeviceView, DeviceView>(
            async ({ accounts, sessions, notifications }) => {
                await accounts.lockForSessions(accountId);
                // Locked, as a logout or a refresh ends it without the account's lock. A deletion of
                // the account deletes its sessions too.
                const locked = await sessions.lockForRefresh(sessionId);
                if (!locked || locked.session.revokedAt) {
                    throw new SessionRevoked(locked?.session.revokeReason ?? "deletion");
                }

                const registeredAt = this.clock.now();
                await notifications.registerDevice(
                    { accountId, deviceId, sessionId, platform, token, registeredAt },
                    MAX_DEVICES_PER_ACCOUNT
                );

                const view = { deviceId, platform, registeredAt: registeredAt.toISOString() };
                return { answer: view, saved: view };
            },
            async (_repositories, saved) => saved
        );
    }

    /** Forgets the account's device; nothing changes when it has none of that id. */
    deleteDevice(accountId: string, deviceId: string): Promise<void> {
        return this.actions.run<undefined, null>(
            async ({ notifications }) => {
                await notifications.deleteDevice(accountId, deviceId);
                return { answer: undefined, saved: null };
            },
            async () => undefined
        );
    }

    private viewOf(disabled: ReadonlyArray<string>): NotificationSettingsView {
        return {
            triggers: enabledNotificationTriggers(this.pack).map((trigger) => ({
                trigger,
                enabled: wantsNotification(this.pack, trigger, disabled),
                playerCanDisable:
                    notificationSettingsOf(this.pack, trigger)?.playerCanDisable ?? false,
            })),
        };
    }
}

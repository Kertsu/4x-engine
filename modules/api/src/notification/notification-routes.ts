import { DEVICE_PLATFORMS, NOTIFICATION_TRIGGERS } from "@4x-engine/core";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** Longest device id a client may choose. */
const MAX_DEVICE_ID_LENGTH = 64;

/** Longer than the tokens of FCM and APNs, with room for others. */
const MAX_DEVICE_TOKEN_LENGTH = 4096;

const DeviceParams = z.object({
    deviceId: z
        .string()
        .min(1)
        .max(MAX_DEVICE_ID_LENGTH)
        .regex(/^[A-Za-z0-9._-]+$/, "a device id holds only letters, digits, '.', '_' and '-'"),
});

/** A token is a secret, so no message about it may repeat it. */
const RegisterDeviceRequest = z.strictObject({
    platform: z.enum(DEVICE_PLATFORMS),
    token: z
        .string()
        .min(1, "the token is empty")
        .max(MAX_DEVICE_TOKEN_LENGTH, "the token is too long")
        .regex(/^[\x21-\x7e]+$/, "the token holds a character a push token never has"),
});

const SetNotificationSettingsRequest = z.strictObject({
    disabled: z.array(z.enum(NOTIFICATION_TRIGGERS)).max(NOTIFICATION_TRIGGERS.length),
});

export function registerNotificationRoutes({ app, services, callers }: RouteContext) {
    const { notifications } = services;

    app.put("/accounts/me/devices/:deviceId", async (request) => {
        const { deviceId } = DeviceParams.parse(request.params);
        const registration = RegisterDeviceRequest.parse(request.body);

        return notifications.registerDevice(
            await callers.callerOf(request),
            deviceId,
            registration
        );
    });

    app.delete("/accounts/me/devices/:deviceId", async (request, reply) => {
        const { deviceId } = DeviceParams.parse(request.params);
        await notifications.deleteDevice(await callers.accountIdOf(request), deviceId);

        return reply.status(StatusCodes.NO_CONTENT).send();
    });

    app.get("/bases/:baseId/notification-settings", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return notifications.settings(await callers.accountIdOf(request), baseId);
    });

    app.put("/bases/:baseId/notification-settings", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { disabled } = SetNotificationSettingsRequest.parse(request.body);

        return notifications.setDisabled(await callers.accountIdOf(request), baseId, disabled);
    });
}

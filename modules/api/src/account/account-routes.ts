import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { NameSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** Longest device label. */
const MAX_DEVICE_LABEL_LENGTH = 64;

/** What the client calls the device, such as "Pixel 8". No control characters. */
const DeviceLabelSchema = z
    .string()
    .trim()
    .min(1)
    .max(MAX_DEVICE_LABEL_LENGTH)
    .regex(/^\P{Cc}*$/u, "a device label has no control characters");

const CreateAccountRequest = z.object({
    name: NameSchema,
    deviceLabel: DeviceLabelSchema.optional(),
});

export function registerAccountRoutes({ app, services, callers }: RouteContext) {
    app.post("/accounts", async (request, reply) => {
        // Off is the answer whatever the body, so a client learns that first.
        services.accounts.requireDevAuth();
        const { name, deviceLabel } = CreateAccountRequest.parse(request.body);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.accounts.createAccount(name, { deviceLabel }));
    });

    app.get("/accounts/me", async (request) =>
        services.accounts.getAccount(await callers.accountIdOf(request))
    );

    app.get("/accounts/me/bases", async (request) => ({
        bases: await services.bases.listBases(await callers.accountIdOf(request)),
    }));
}

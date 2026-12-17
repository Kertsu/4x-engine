import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { DeviceLabelSchema } from "../account/account-routes.js";
import type { RouteContext } from "../shared/route-context.js";

/**
 * The largest body of a sign-in. Far more than any credential needs (an ID token has a
 * few kilobytes), and a stranger can't make the server parse megabytes.
 */
const MAX_CREDENTIAL_BODY_BYTES = 16 * 1024;

/** Longest name of a provider. */
const MAX_PROVIDER_LENGTH = 32;

/** A provider's name, such as "guest". Never repeated in an answer. */
const ProviderSchema = z
    .string()
    .min(1)
    .max(MAX_PROVIDER_LENGTH)
    .regex(/^[a-z0-9-]+$/, "a provider is a lowercase name");

/** Whatever the provider takes; it checks it, and nothing else reads it. */
const SignInRequest = z.object({
    provider: ProviderSchema,
    credential: z.unknown(),
    deviceLabel: DeviceLabelSchema.optional(),
});

/** Signing in with an identity. It takes no Idempotency-Key and no access token (see action-keys.ts). */
export function registerIdentityRoutes({ app, services }: RouteContext) {
    app.post("/auth/sign-in", { bodyLimit: MAX_CREDENTIAL_BODY_BYTES }, async (request, reply) => {
        const { provider, credential, deviceLabel } = SignInRequest.parse(request.body);
        const { created, ...signedIn } = await services.identities.signIn(provider, credential, {
            deviceLabel,
        });

        return reply.status(created ? StatusCodes.CREATED : StatusCodes.OK).send(signedIn);
    });
}

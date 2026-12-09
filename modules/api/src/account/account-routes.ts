import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { NameSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const CreateAccountRequest = z.object({ name: NameSchema });

export function registerAccountRoutes({ app, services }: RouteContext) {
    app.post("/accounts", async (request, reply) => {
        const { name } = CreateAccountRequest.parse(request.body);

        return reply.status(StatusCodes.CREATED).send(await services.accounts.createAccount(name));
    });
}

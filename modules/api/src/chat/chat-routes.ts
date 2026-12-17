import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const ChatParams = BaseParams.extend({ kind: z.enum(["world", "alliance"]) });

const ListChatMessagesRequest = z.object({
    after: z
        .string()
        .regex(/^\d+$/, "after is a seq: a whole number")
        .transform(Number)
        .pipe(z.number().max(Number.MAX_SAFE_INTEGER))
        .optional(),
});

const PostChatMessageRequest = z.object({ text: z.string() });

export function registerChatRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/chat/:kind/messages", async (request, reply) => {
        const { baseId, kind } = ChatParams.parse(request.params);
        const { after } = ListChatMessagesRequest.parse(request.query);
        const accountId = await callers.accountIdOf(request);

        return reply
            .header("Cache-Control", "no-store")
            .send(await services.chat.listMessages(accountId, baseId, kind, after));
    });

    app.post("/bases/:baseId/chat/:kind/messages", async (request, reply) => {
        const { baseId, kind } = ChatParams.parse(request.params);
        const { text } = PostChatMessageRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await services.chat.postMessage(accountId, baseId, kind, text));
    });
}

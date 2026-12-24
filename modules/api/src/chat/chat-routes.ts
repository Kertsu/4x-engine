import type { ChatAddress } from "@4x-engine/core";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { BaseParams, CursorTimeSchema, UuidSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const ChatParams = BaseParams.extend({ kind: z.enum(["world", "alliance"]) });

const DirectChatParams = BaseParams.extend({ otherBaseId: UuidSchema });

const ListChatMessagesRequest = z.object({
    after: z
        .string()
        .regex(/^\d+$/, "after is a seq: a whole number")
        .transform(Number)
        .pipe(z.number().max(Number.MAX_SAFE_INTEGER))
        .optional(),
});

/** The `next` of a page of threads: the last message's time and the other base of its last one. */
const ListChatThreadsRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([CursorTimeSchema, UuidSchema]))
        .optional(),
});

const ReadChatRequest = z.object({ seq: z.int().min(0) });

const PostChatMessageRequest = z.object({ text: z.string() });

export function registerChatRoutes({ app, services, callers }: RouteContext) {
    /** The routes of a channel, under `path`: `parse` reads whose it is and which from the path. */
    const registerChannel = (
        path: string,
        parse: (params: unknown) => { baseId: string; address: ChatAddress }
    ) => {
        app.get(`${path}/messages`, async (request, reply) => {
            const { baseId, address } = parse(request.params);
            const { after } = ListChatMessagesRequest.parse(request.query);
            const accountId = await callers.accountIdOf(request);

            return reply
                .header("Cache-Control", "no-store")
                .send(await services.chat.listMessages(accountId, baseId, address, after));
        });

        app.post(`${path}/messages`, async (request, reply) => {
            const { baseId, address } = parse(request.params);
            const { text } = PostChatMessageRequest.parse(request.body);
            const accountId = await callers.accountIdOf(request);

            return reply
                .status(StatusCodes.CREATED)
                .send(await services.chat.postMessage(accountId, baseId, address, text));
        });

        app.post(`${path}/read`, async (request, reply) => {
            const { baseId, address } = parse(request.params);
            const { seq } = ReadChatRequest.parse(request.body);
            const accountId = await callers.accountIdOf(request);

            return reply.send(await services.chat.markRead(accountId, baseId, address, seq));
        });
    };

    registerChannel("/bases/:baseId/chat/:kind", (params) => {
        const { baseId, kind } = ChatParams.parse(params);
        return { baseId, address: { kind } };
    });
    registerChannel("/bases/:baseId/chat/direct/:otherBaseId", (params) => {
        const { baseId, otherBaseId } = DirectChatParams.parse(params);
        return { baseId, address: { kind: "direct", otherBaseId } };
    });

    app.get("/bases/:baseId/chat", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);

        return reply
            .header("Cache-Control", "no-store")
            .send(await services.chat.summary(accountId, baseId));
    });

    app.get("/bases/:baseId/chat/direct", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = ListChatThreadsRequest.parse(request.query);
        const accountId = await callers.accountIdOf(request);

        return reply
            .header("Cache-Control", "no-store")
            .send(
                await services.chat.listThreads(
                    accountId,
                    baseId,
                    after && { lastPostedAt: after[0], otherBaseId: after[1] }
                )
            );
    });
}

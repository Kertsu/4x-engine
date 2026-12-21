import {
    DomainEventBus,
    listenForSessionEnds,
    LivePublisher,
    sessionsTopic,
    SESSION_ENDS_PER_MESSAGE,
    SESSIONS_ENDED,
} from "@4x-engine/application";
import type { LiveMessage, LiveRelay, SessionRevokeReason } from "@4x-engine/core";
import { encodeLiveMessage, MAX_LIVE_PAYLOAD_BYTES, PgUnitOfWork } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. */
let database: ReturnType<typeof connectForTest>;

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** What a revocation of these sessions sends to the relay once it has committed. */
async function publishedFor(
    accountId: string,
    sessionIds: ReadonlyArray<string> | "all",
    reason: SessionRevokeReason
) {
    const published: Array<{ topic: string; message: LiveMessage }> = [];
    const relay: LiveRelay = {
        publish: async (topic, message) => void published.push({ topic, message }),
        subscribe: () => () => {},
        onMissed: () => () => {},
    };
    const bus = new DomainEventBus((error) => expect.fail(String(error)));
    listenForSessionEnds(bus, new LivePublisher(relay));

    await bus.run(new PgUnitOfWork(database), async (_repositories, domainEvents) =>
        domainEvents.publish("account.sessions-revoked", { accountId, sessionIds, reason })
    );
    await bus.idle();

    return published;
}

describe("the message of ended sessions", () => {
    it("names at most 100 sessions, so that it keeps its data on the relay", async () => {
        const accountId = crypto.randomUUID();
        const ids = Array.from({ length: 2 * SESSION_ENDS_PER_MESSAGE + 1 }, () =>
            crypto.randomUUID()
        );

        const published = await publishedFor(accountId, ids, "sign-out-everywhere");

        expect(published.map(({ message }) => message.data)).toEqual([
            { sessionIds: ids.slice(0, 100), reason: "sign-out-everywhere" },
            { sessionIds: ids.slice(100, 200), reason: "sign-out-everywhere" },
            { sessionIds: ids.slice(200), reason: "sign-out-everywhere" },
        ]);
        for (const { topic, message } of published) {
            expect(topic).toBe(sessionsTopic(accountId));
            expect(message.type).toBe(SESSIONS_ENDED);
            const payload = encodeLiveMessage(topic, message) ?? "";
            expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(MAX_LIVE_PAYLOAD_BYTES);
            expect(JSON.parse(payload)).toHaveProperty("data", message.data);
        }
    });

    it("isn't sent for `all`, which no revocation sends", async () => {
        expect(await publishedFor(crypto.randomUUID(), "all", "ban")).toEqual([]);
    });
});

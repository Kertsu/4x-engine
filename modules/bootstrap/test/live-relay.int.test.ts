import { baseTopic, DomainEventBus, LivePublisher } from "@4x-engine/application";
import type { LiveEnvelope, LiveMessage } from "@4x-engine/core";
import {
    LIVE_RELAY_APPLICATION_NAME,
    PgLiveRelay,
    PgUnitOfWork,
    runMigrations,
    type Connection,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { delayLiveMessages } from "./late-live-messages.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    startProxy,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

/** Matches a relay's connection in `pg_stat_activity`. */
const RELAY_CONNECTION = `application_name = '${LIVE_RELAY_APPLICATION_NAME}'`;

const TOPIC = baseTopic("4b3c2a5e-0000-4000-8000-000000000001");
const OTHER_TOPIC = baseTopic("4b3c2a5e-0000-4000-8000-000000000002");

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let databaseUrl: string;
/** The test's own way in. */
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
}, 120_000);

afterAll(() => postgres?.stop());

beforeEach(async () => {
    delayLiveMessages();
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A server's relay on the test's database, with what it reported. */
async function startRelay() {
    const problems: Array<string> = [];
    const relay = new PgLiveRelay(databaseUrl, {
        timeoutMs: 10_000,
        retryMs: 20,
        onProblem: (problem) => problems.push(problem),
    });
    onTestFinished(() => relay.close());
    await relay.start();

    return { relay, problems };
}

/** Everything `relay` passes on of `topic`. */
function receiver(relay: PgLiveRelay, topic = TOPIC) {
    const received: Array<LiveEnvelope> = [];
    relay.subscribe(topic, (envelope) => received.push(envelope));

    return {
        received,
        /** Waits until it has `count` messages, and returns them. */
        async first(count: number) {
            await vi.waitUntil(() => received.length >= count, WAIT);
            return received.slice(0, count);
        },
    };
}

const doorbell = (cursor: number): LiveMessage => ({ type: "test.rang", cursor });

it("passes a message to every server's subscribers of its topic, the sender's too", async () => {
    const [one, other] = [await startRelay(), await startRelay()];
    const [atOne, atOther] = [receiver(one.relay), receiver(other.relay)];
    const elsewhere = receiver(other.relay, OTHER_TOPIC);
    await expectSessions(database, RELAY_CONNECTION, 2);

    await one.relay.publish(TOPIC, { ...doorbell(1), data: { id: "r" } });

    const sent = { topic: TOPIC, type: "test.rang", cursor: 1, data: { id: "r" } };
    expect(await atOne.first(1)).toEqual([sent]);
    expect(await atOther.first(1)).toEqual([sent]);
    // The next message of the other topic is the first that topic gets.
    await one.relay.publish(OTHER_TOPIC, doorbell(2));
    expect(await elsewhere.first(1)).toMatchObject([{ cursor: 2 }]);
    expect(atOther.received).toHaveLength(1);
});

it("stops passing on a topic to a subscriber that left", async () => {
    const { relay } = await startRelay();
    const staying = receiver(relay);
    const leaving: Array<LiveEnvelope> = [];
    const leave = relay.subscribe(TOPIC, (envelope) => leaving.push(envelope));

    await relay.publish(TOPIC, doorbell(1));
    await staying.first(1);
    leave();
    await relay.publish(TOPIC, doorbell(2));

    await staying.first(2);
    expect(leaving).toEqual([{ topic: TOPIC, type: "test.rang", cursor: 1 }]);
});

it("sends a courier over 7000 bytes as a doorbell, counting bytes, not characters", async () => {
    const { relay } = await startRelay();
    const listening = receiver(relay);

    // 6,000 bytes in 2,000 characters, then 9,000 bytes in 3,000.
    await relay.publish(TOPIC, { ...doorbell(1), data: "€".repeat(2000) });
    await relay.publish(TOPIC, { ...doorbell(2), data: "€".repeat(3000) });

    const [courier, bell] = await listening.first(2);
    expect(courier).toMatchObject({ cursor: 1, data: "€".repeat(2000) });
    expect(bell).toEqual({ topic: TOPIC, type: "test.rang", cursor: 2 });
});

it("keeps a message's audience, also as a doorbell, and never adds one", async () => {
    const { relay } = await startRelay();
    const listening = receiver(relay);

    await relay.publish(TOPIC, { ...doorbell(1), audience: 7, data: "x" });
    await relay.publish(TOPIC, { ...doorbell(2), audience: 8, data: "€".repeat(3000) });
    await relay.publish(TOPIC, doorbell(3));

    expect(await listening.first(3)).toEqual([
        { topic: TOPIC, type: "test.rang", cursor: 1, audience: 7, data: "x" },
        { topic: TOPIC, type: "test.rang", cursor: 2, audience: 8 },
        { topic: TOPIC, type: "test.rang", cursor: 3 },
    ]);
});

it("publishes after the commit, and nothing when the work rolls back", async () => {
    const { relay } = await startRelay();
    const listening = receiver(relay);
    const bus = new DomainEventBus(() => {});
    const publisher = new LivePublisher(relay);
    let failing = true;
    bus.listen("alliance.disbanded", (_event, context) =>
        publisher.publishAfterCommit(context, TOPIC, doorbell(failing ? 1 : 2))
    );
    bus.listen("alliance.disbanded", () => {
        if (failing) {
            throw new Error("the listener fails the work");
        }
    });
    await runMigrations(database);
    const unitOfWork = new PgUnitOfWork(database);
    const disband = () =>
        bus.run(unitOfWork, async (_repositories, events) =>
            events.publish("alliance.disbanded", {
                allianceId: crypto.randomUUID(),
                at: new Date(),
            })
        );

    await expect(disband()).rejects.toThrow("the listener fails the work");
    failing = false;
    await disband();
    await bus.idle();

    // The relay sends in order, so a message of the first try would have come first.
    expect(await listening.first(1)).toMatchObject([{ cursor: 2 }]);
    expect(listening.received).toHaveLength(1);
});

it("tells of missed messages once it listens again after losing its connection", async () => {
    const { relay, problems } = await startRelay();
    const listening = receiver(relay);
    let missed = 0;
    relay.onMissed(() => (missed += 1));
    await expectSessions(database, RELAY_CONNECTION, 1);

    expect(await terminateSessions(database, RELAY_CONNECTION)).toBe(1);

    await vi.waitUntil(() => missed === 1, WAIT);
    expect(problems).toContain("the live relay lost its connection, and tries again");
    await expectSessions(database, RELAY_CONNECTION, 1);
    await relay.publish(TOPIC, doorbell(1));
    expect(await listening.first(1)).toMatchObject([{ cursor: 1 }]);
    expect(missed).toBe(1);
});

it("notices a database that stops answering, keeps trying, and drops what is sent meanwhile", async () => {
    const proxy = await startProxy(databaseUrl);
    const problems: Array<string> = [];
    const relay = new PgLiveRelay(proxy.url, {
        timeoutMs: 500,
        retryMs: 20,
        heartbeatMs: 100,
        onProblem: (problem) => problems.push(problem),
    });
    onTestFinished(() => relay.close());
    await relay.start();
    const listening = receiver(relay);
    let missed = 0;
    relay.onMissed(() => (missed += 1));

    proxy.freeze();
    // The check that the connection answers, then at least one try to connect again.
    await vi.waitUntil(() => problems.length >= 2, WAIT);
    // Dropped at once: it neither waits for the database nor fails.
    await relay.publish(TOPIC, doorbell(1));
    expect(missed).toBe(0);
    proxy.thaw();

    await vi.waitUntil(() => missed === 1, WAIT);
    await relay.publish(TOPIC, doorbell(2));
    expect(await listening.first(1)).toMatchObject([{ cursor: 2 }]);
});

it("tells every server of messages dropped from a full queue, and logs that once", async () => {
    const [sender, other] = [await startRelay(), await startRelay()];
    const listening = receiver(other.relay);
    let missed = 0;
    other.relay.onMissed(() => (missed += 1));

    // Far more at once than may wait to be sent.
    await Promise.all(
        Array.from({ length: 3000 }, (_, index) => sender.relay.publish(TOPIC, doorbell(index)))
    );

    await vi.waitUntil(() => missed >= 1, WAIT);
    expect(listening.received.length).toBeLessThan(3000);
    // Told once the sender's notice is answered, which may come after the other got it.
    await vi.waitUntil(
        () => sender.problems.some((problem) => /^\d+ live messages were lost/.test(problem)),
        WAIT
    );
    const full = sender.problems.filter((problem) => problem.includes("too many"));
    expect(full).toHaveLength(1);
});

/**
 * A relay behind a proxy that can freeze, and another on the database. Resolves once the sender
 * listens: it got a message the other sent.
 */
async function senderBehindProxy() {
    const proxy = await startProxy(databaseUrl);
    const problems: Array<string> = [];
    const sender = new PgLiveRelay(proxy.url, {
        timeoutMs: 500,
        retryMs: 20,
        heartbeatMs: 60_000,
        missedIntervalMs: 0,
        onProblem: (problem) => problems.push(problem),
    });
    onTestFinished(() => sender.close());
    await sender.start();
    const other = await startRelay();
    let missed = 0;
    other.relay.onMissed(() => (missed += 1));
    // On a busy machine the first try may fail, and a session shows before its LISTEN ends.
    const atSender = receiver(sender, OTHER_TOPIC);
    await vi.waitUntil(async () => {
        await other.relay.publish(OTHER_TOPIC, doorbell(0));
        return atSender.received.length > 0;
    }, WAIT);

    return { proxy, sender, problems, missed: () => missed };
}

/** Waits until `problems` holds `line`. */
const reported = (problems: Array<string>, line: string) =>
    vi.waitUntil(() => problems.includes(line), WAIT);

it("tells every server of messages lost while its connection was down", async () => {
    const { proxy, sender, problems, missed } = await senderBehindProxy();

    proxy.freeze();
    // Sent into a connection that stopped answering: it fails, and the connection is given up.
    await sender.publish(TOPIC, doorbell(1));
    expect(problems).toContain("a live message to " + TOPIC + " wasn't sent");
    // Without a connection: dropped at once.
    await sender.publish(TOPIC, doorbell(2));
    expect(missed()).toBe(0);
    proxy.thaw();

    await vi.waitUntil(() => missed() === 1, WAIT);
    await reported(
        problems,
        "2 live messages were lost; every server's sockets are told to read again"
    );
});

it("counts the messages that waited behind one that failed", async () => {
    const { proxy, sender, problems, missed } = await senderBehindProxy();

    proxy.freeze();
    // The first fails; the others wait behind it, and find its connection given up.
    await Promise.all([1, 2, 3, 4, 5].map((cursor) => sender.publish(TOPIC, doorbell(cursor))));
    proxy.thaw();

    await vi.waitUntil(() => missed() === 1, WAIT);
    await reported(
        problems,
        "5 live messages were lost; every server's sockets are told to read again"
    );
});

it("passes on missed messages at most once an interval, and the last ones after it", async () => {
    const sender = await startRelay();
    const intervalMs = 2000;
    const other = new PgLiveRelay(databaseUrl, {
        timeoutMs: 10_000,
        missedIntervalMs: intervalMs,
        onProblem: () => {},
    });
    onTestFinished(() => other.close());
    await other.start();
    const told: Array<number> = [];
    other.onMissed(() => told.push(performance.now()));
    const tooLarge = baseTopic("x".repeat(8000));

    // Three drops, each told by a notice of its own.
    for (let notice = 1; notice <= 3; notice++) {
        await sender.relay.publish(tooLarge, doorbell(notice));
        await vi.waitUntil(
            () =>
                sender.problems.filter((problem) => problem.includes("were lost")).length ===
                notice,
            WAIT
        );
    }

    await vi.waitUntil(() => told.length >= 2, WAIT);
    expect(told[1] - told[0]).toBeGreaterThanOrEqual(intervalMs - 1);
    // The last two came within the interval and became one.
    expect(told).toHaveLength(2);
});

it("closes its connection, and then sends nothing", async () => {
    const { relay } = await startRelay();
    await relay.close();

    await expectSessions(database, RELAY_CONNECTION, 0);
    // Publishing on a closed relay sends nothing and throws nothing.
    await relay.publish(TOPIC, doorbell(1));
});

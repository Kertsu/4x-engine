import { rm } from "node:fs/promises";

import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    onTestFinished,
    vi,
} from "vitest";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount } from "./accounts.js";
import {
    BUNDLE_ID,
    createChain,
    SIGNED_AT,
    signData,
    signWithPublicKeyAsSecret,
    startAppStoreApiStub,
    tamper,
    transactionOf,
    x5cOf,
    type Notice,
} from "./app-store-stub.js";
import { createPack } from "./content-packs.js";
import { startGooglePlayStub } from "./google-play-stub.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres, WAIT } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const chain = createChain();
const appStore = { bundleId: BUNDLE_ID, sandbox: false, testRoot: chain.root.certificate };

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await createPack({
        resources: [{ id: "gems", premium: true }],
        buildings: [],
        products: [{ id: "starter.pack", reward: { resources: { gems: 500 } } }],
    });
}, 120_000);

afterAll(async () => {
    await postgres?.stop();
    if (contentPackDir) {
        await rm(contentPackDir, { recursive: true, force: true });
    }
});

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

async function startApp(config: Partial<AppConfig> = {}): Promise<FastifyInstance> {
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        maintenanceToken: "maintenance",
        appStore,
        ...config,
    });
    onTestFinished(() => app.close());

    return app;
}

type Player = Awaited<ReturnType<typeof player>>;

async function player(app: FastifyInstance) {
    const { accountId, headers } = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers });
    expect(founded.statusCode).toBe(201);

    return { accountId, id: String(founded.json().id), headers };
}

const submit = (app: FastifyInstance, { id, headers }: Player, signedTransaction: unknown) =>
    app.inject({
        method: "POST",
        url: `/bases/${id}/receipts`,
        headers,
        payload: { provider: "app-store", receipt: { signedTransaction } },
    });

async function gemsOf(app: FastifyInstance, { id, headers }: Player): Promise<number> {
    const base = await app.inject({ url: `/bases/${id}`, headers });

    return base.json<{ resources: { gems: { amount: number } } }>().resources.gems.amount;
}

const savedReceipts = () => database.select().from(schema.receipts);

it("grants a purchase once, and answers a resend with the saved grant", async () => {
    const app = await startApp();
    const buyer = await player(app);
    const token = buyer.accountId.toUpperCase();
    const first = await submit(
        app,
        buyer,
        signData(chain, transactionOf(token, { signedDate: SIGNED_AT.getTime() }))
    );

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
        provider: "app-store",
        transactionId: "2000000123456789",
        productId: "starter.pack",
        status: "granted",
        amounts: { gems: 500 },
    });
    // StoreKit may sign the same transaction again at another time.
    const signedLater = { signedDate: SIGNED_AT.getTime() + 60_000 };
    const resent = await submit(app, buyer, signData(chain, transactionOf(token, signedLater)));
    expect(resent.statusCode).toBe(200);
    expect(resent.json()).toEqual(first.json());
    expect(await gemsOf(app, buyer)).toBe(500);
    expect(await savedReceipts()).toEqual([
        expect.objectContaining({ accountId: buyer.accountId, environment: "production" }),
    ]);
});

it("grants once when two servers get the purchase at the same time", async () => {
    const servers = [await startApp(), await startApp()];
    const buyer = await player(servers[0]);
    const signed = signData(chain, transactionOf(buyer.accountId));

    const answers = await behindBaseLock(database, buyer.id, () =>
        servers.map((server) => submit(server, buyer, signed))
    );

    expect(answers.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    expect(answers[1].json()).toEqual(answers[0].json());
    expect(await gemsOf(servers[0], buyer)).toBe(500);
    expect(await savedReceipts()).toHaveLength(1);
});

it("doesn't grant another account's purchase", async () => {
    const app = await startApp();
    const [buyer, thief] = [await player(app), await player(app)];
    const signed = signData(chain, transactionOf(buyer.accountId));

    for (const transaction of [signed, signData(chain, transactionOf("", {}))]) {
        const stolen = await submit(app, thief, transaction);
        expect(stolen.statusCode).toBe(401);
        expect(stolen.json()).toMatchObject({ error: "RECEIPT_ACCOUNT_MISMATCH" });
    }

    expect(await savedReceipts()).toEqual([]);
    expect((await submit(app, buyer, signed)).statusCode).toBe(200);
});

it("grants sandbox purchases only while the sandbox is on, and marks them", async () => {
    const [off, on] = [
        await startApp(),
        await startApp({ appStore: { ...appStore, sandbox: true } }),
    ];
    const buyer = await player(off);
    const signed = signData(chain, transactionOf(buyer.accountId, { environment: "Sandbox" }));

    const refused = await submit(off, buyer, signed);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "INVALID_RECEIPT" });
    expect(await savedReceipts()).toEqual([]);

    expect((await submit(on, buyer, signed)).statusCode).toBe(200);
    expect(await savedReceipts()).toEqual([expect.objectContaining({ environment: "sandbox" })]);
});

it("doesn't grant a purchase Apple refunded, and keeps an earlier grant until refunds are polled", async () => {
    const app = await startApp();
    const buyer = await player(app);
    const revocationDate = SIGNED_AT.getTime();
    const refundedOf = (id: string) =>
        signData(
            chain,
            transactionOf(buyer.accountId, {
                transactionId: id,
                originalTransactionId: id,
                revocationDate,
            })
        );

    const refused = await submit(app, buyer, refundedOf("1"));
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "RECEIPT_VOIDED" });
    expect(await gemsOf(app, buyer)).toBe(0);

    const granted = await submit(app, buyer, signData(chain, transactionOf(buyer.accountId)));
    const resent = await submit(app, buyer, refundedOf("2000000123456789"));
    expect(resent.statusCode).toBe(200);
    expect(resent.json()).toEqual(granted.json());
});

it("leaves the App Store's refund cursor while it has no key to ask for refunds", async () => {
    const app = await startApp({ receiptsFake: true });

    const pass = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });

    expect(pass.statusCode).toBe(200);
    const unitOfWork = new PgUnitOfWork(database);
    expect(await unitOfWork.run(({ receipts }) => receipts.voidCursor("fake"))).not.toBeNull();
    expect(await unitOfWork.run(({ receipts }) => receipts.voidCursor("app-store"))).toBeNull();
});

it("answers hostile receipts with 400, and logs nothing of them", async () => {
    const lines: Array<string> = [];
    const app = await startApp({
        logger: serverLogger({ write: (line: string) => void lines.push(line) }),
    });
    const buyer = await player(app);
    const transaction = transactionOf(buyer.accountId, { note: "Qzvxmarker" });
    const signed = signData(chain, transaction);
    const { signer, intermediate, root } = chain;
    const x5c = x5cOf(signer, intermediate, root);
    const hostile: Array<unknown> = [
        tamper(signed, { header: { alg: "none", x5c }, signature: "" }),
        signWithPublicKeyAsSecret(chain, transaction),
        signData(createChain(), transaction),
        signData(createChain({ root, signer: { mark: undefined } }), transaction),
        tamper(signed, { payload: { ...transaction, productId: "other.pack" } }),
        signData(chain, transaction, { x5c: [...x5c, x5c[2]] }),
        signData(chain, transaction, { x5c: x5c.slice(0, 2) }),
        signData(chain, { ...transaction, quantity: "Qzvxmarker" }),
        signData(chain, { ...transaction, transactionId: { $ne: "Qzvxmarker" } }),
        signData(chain, "Qzvxmarker"),
        `Qzvxmarker${signed}`,
        "Qzvxmarker".repeat(50_000),
        "%%%.Qzvxmarker.\0",
        { Qzvxmarker: true },
        null,
    ];

    for (const receipt of hostile) {
        const answer = await submit(app, buyer, receipt);
        expect(answer.statusCode).toBe(400);
        expect(answer.json()).toMatchObject({ error: "INVALID_RECEIPT" });
        expect(answer.body).not.toContain("Qzvxmarker");
    }
    const huge = await submit(app, buyer, "Qzvxmarker".repeat(200_000));
    expect(huge.statusCode).toBe(413);

    expect(lines.length).toBeGreaterThan(0);
    const log = lines.join("");
    const [header, payload] = signed.split(".");
    for (const secret of ["Qzvxmarker", header.slice(0, 60), payload.slice(0, 60), x5c[0]]) {
        expect(log).not.toContain(secret);
    }
    expect(await savedReceipts()).toEqual([]);
});

it("takes no App Store receipt while it isn't configured", async () => {
    const app = await startApp({ appStore: undefined });
    const buyer = await player(app);

    const answer = await submit(app, buyer, signData(chain, transactionOf(buyer.accountId)));

    expect(answer.statusCode).toBe(400);
    expect(answer.json()).toMatchObject({ error: "UNKNOWN_RECEIPT_PROVIDER" });
});

const maintain = async (app: FastifyInstance) => {
    const pass = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pass.statusCode).toBe(200);

    return pass.json<{ refundedReceipts: number; failedRefundPolls: Array<string> }>();
};
const buy = async (app: FastifyInstance, buyer: Player, id: string, environment?: string) =>
    submit(
        app,
        buyer,
        signData(
            chain,
            transactionOf(buyer.accountId, {
                transactionId: id,
                originalTransactionId: id,
                ...(environment && { environment }),
            })
        )
    );
const refund = (id: string, changes: Partial<Notice> = {}): Notice => ({
    type: "REFUND",
    signedAt: new Date(),
    ...changes,
    transaction: {
        transactionId: id,
        originalTransactionId: id,
        revocationDate: Date.now() - 60_000,
        ...changes.transaction,
    },
});
const statuses = async () =>
    Object.fromEntries(
        (await savedReceipts()).map(({ transactionId, status }) => [transactionId, status])
    );
const cursor = async (poll = "app-store") =>
    (await new PgUnitOfWork(database).run(({ receipts }) => receipts.voidCursor(poll)))?.through ??
    null;
const refundCountOf = async ({ accountId }: Player) =>
    (await new PgUnitOfWork(database).run(({ accounts }) => accounts.findById(accountId)))
        ?.refundCount;

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

describe("refunds", () => {
    let apple: Awaited<ReturnType<typeof startAppStoreApiStub>>;

    beforeEach(async () => {
        apple = await startAppStoreApiStub(chain, { pageSize: 1 });
    });
    afterEach(() => apple.close());

    const startAsking = (config: Partial<AppConfig> = {}) =>
        startApp({ appStore: { ...appStore, api: apple.config }, ...config });

    it("takes a refunded purchase back once, also from two servers at once", async () => {
        const servers = [await startAsking(), await startAsking()];
        const buyer = await player(servers[0]);
        for (const id of ["1", "2", "3"]) {
            expect((await buy(servers[0], buyer, id)).statusCode).toBe(200);
        }
        apple.notices = [refund("1"), { ...refund("2"), type: "CONSUMPTION_REQUEST" }, refund("3")];

        const passes = await Promise.all(servers.map(maintain));

        expect(passes.map((pass) => pass.refundedReceipts).reduce((sum, n) => sum + n)).toBe(2);
        expect(await statuses()).toEqual({ 1: "voided", 2: "granted", 3: "voided" });
        expect(await gemsOf(servers[0], buyer)).toBe(500);
        expect(await refundCountOf(buyer)).toBe(2);
        // Apple lists them for a week more.
        expect(await maintain(servers[1])).toMatchObject({ refundedReceipts: 0 });
        expect(await refundCountOf(buyer)).toBe(2);
        expect(await gemsOf(servers[0], buyer)).toBe(500);
    });

    it("loses nothing when Apple's answer breaks off between two pages", async () => {
        const app = await startAsking();
        const buyer = await player(app);
        await buy(app, buyer, "1");
        await buy(app, buyer, "2");
        await maintain(app);
        const before = await cursor();
        expect(before).not.toBeNull();

        apple.notices = [refund("1"), refund("2")];
        apple.interfere = ({ paginationToken }) => (paginationToken ? { status: 500 } : undefined);
        expect(await maintain(app)).toMatchObject({
            refundedReceipts: 0,
            failedRefundPolls: ["app-store"],
        });
        expect(await cursor()).toEqual(before);
        expect(await statuses()).toEqual({ 1: "granted", 2: "granted" });

        apple.interfere = () => undefined;
        expect(await maintain(app)).toMatchObject({ refundedReceipts: 2, failedRefundPolls: [] });
        expect(await statuses()).toEqual({ 1: "voided", 2: "voided" });
        expect(Number(await cursor())).toBeGreaterThan(Number(before));
    });

    it("refuses a purchase that was refunded before the engine saw it, unless Apple reverses it", async () => {
        const app = await startAsking();
        const buyer = await player(app);
        apple.notices = [refund("1"), refund("2")];
        expect(await maintain(app)).toMatchObject({ refundedReceipts: 0 });

        // Signed before the refund, so the receipt itself doesn't say it.
        expect((await buy(app, buyer, "1")).json()).toMatchObject({ error: "RECEIPT_VOIDED" });
        expect((await buy(app, buyer, "2")).json()).toMatchObject({ error: "RECEIPT_VOIDED" });
        expect(await refundCountOf(buyer)).toBe(0);

        apple.notices.push(refund("2", { type: "REFUND_REVERSED" }));
        await maintain(app);
        expect((await buy(app, buyer, "1")).statusCode).toBe(409);
        expect((await buy(app, buyer, "2")).statusCode).toBe(200);
    });

    it("gives the goods back when Apple reverses a refund, until it refunds once more", async () => {
        const app = await startAsking();
        const buyer = await player(app);
        await buy(app, buyer, "1");
        const steps = [
            { notice: refund("1", { signedAt: minutesAgo(30) }), status: "voided", gems: 0 },
            {
                notice: refund("1", { type: "REFUND_REVERSED", signedAt: minutesAgo(20) }),
                status: "granted",
                gems: 500,
            },
            { notice: refund("1", { signedAt: minutesAgo(10) }), status: "voided", gems: 0 },
        ];
        for (const { notice, status, gems } of steps) {
            // Apple lists the newest first or last; what it signed last counts.
            apple.notices = [notice, ...apple.notices];
            for (let pass = 0; pass < 2; pass++) {
                await maintain(app);
                expect(await statuses()).toEqual({ 1: status });
                expect(await gemsOf(app, buyer)).toBe(gems);
                expect(await refundCountOf(buyer)).toBe(status === "voided" ? 1 : 0);
            }
        }
    });

    it("changes nothing for a sandbox refund while the sandbox is off, and never counts one", async () => {
        const on = await startAsking({
            appStore: { ...appStore, sandbox: true, api: apple.config },
        });
        const off = await startAsking();
        const buyer = await player(on);
        expect((await buy(on, buyer, "1", "Sandbox")).statusCode).toBe(200);
        apple.notices = [refund("1", { environment: "Sandbox" })];

        expect(await maintain(off)).toMatchObject({ refundedReceipts: 0, failedRefundPolls: [] });
        expect(await statuses()).toEqual({ 1: "granted" });
        expect(await cursor("app-store:sandbox")).toBeNull();

        // Its own cursor, so the time it was off isn't skipped.
        expect(await maintain(on)).toMatchObject({ refundedReceipts: 1 });
        expect(await statuses()).toEqual({ 1: "voided" });
        expect(await gemsOf(on, buyer)).toBe(0);
        expect(await refundCountOf(buyer)).toBe(0);
    });

    it("goes on with Google Play while Apple fails, and says so once, without a secret", async () => {
        const lines: Array<string> = [];
        const orders: Array<string> = [];
        const play = await startGooglePlayStub(({ url }) => ({
            body:
                url.pathname === "/token"
                    ? { access_token: "play-token", expires_in: 3600 }
                    : {
                          voidedPurchases: orders.map((orderId) => ({
                              orderId,
                              voidedTimeMillis: String(Date.now() - 1000),
                          })),
                      },
        }));
        onTestFinished(() => play.close());
        const app = await startAsking({
            googlePlay: play.config,
            pruneIntervalMs: 20,
            logger: serverLogger({ write: (line: string) => void lines.push(line) }),
        });
        apple.interfere = () => ({ status: 401, body: { errorMessage: "Qzvxmarker" } });
        orders.push("GPA.1");

        // By its own loop and by the operators' route.
        await expect.poll(() => apple.requests.length, WAIT).toBeGreaterThan(5);
        const pass = await maintain(app);

        expect(pass).toMatchObject({ failedRefundPolls: ["app-store"] });
        expect(await database.$count(schema.unmatchedReceiptVoids)).toBe(1);
        expect(await cursor("google-play")).not.toBeNull();
        expect(await cursor()).toBeNull();
        const log = lines.join("");
        expect(lines.filter((line) => line.includes("(HTTP 401)"))).toHaveLength(1);
        expect(log).toContain("maintenance complete");
        const tokens = apple.requests.map(({ authorization }) => String(authorization).slice(7));
        for (const secret of ["Qzvxmarker", apple.privateKeyPem.split("\n")[1], ...tokens]) {
            expect(log).not.toContain(secret);
            expect(JSON.stringify(pass)).not.toContain(secret);
        }

        apple.interfere = () => undefined;
        await expect.poll(() => lines.join(""), WAIT).toContain("refunds are read again");
    });

    it("stops at once while Apple answers neither for paid purchases nor for the sandbox", async () => {
        const app = await startAsking({
            appStore: { ...appStore, sandbox: true, api: apple.config },
            pruneIntervalMs: 20,
        });
        const environments = () => new Set(apple.requests.map(({ environment }) => environment));
        await expect.poll(() => environments().size, WAIT).toBe(2);
        // From here on every request that comes in stays unanswered.
        apple.interfere = () => "hang";
        apple.requests.length = 0;
        await expect.poll(() => environments().size, WAIT).toBe(2);

        const stoppedAt = performance.now();
        await app.close();

        // Each request may take 10 seconds, and a pass waits 15.
        expect(performance.now() - stoppedAt).toBeLessThan(5000);
    });
});

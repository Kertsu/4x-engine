import { rm } from "node:fs/promises";

import { PgUnitOfWork, schema, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount } from "./accounts.js";
import {
    BUNDLE_ID,
    createChain,
    SIGNED_AT,
    signData,
    signWithPublicKeyAsSecret,
    tamper,
    transactionOf,
    x5cOf,
} from "./app-store-stub.js";
import { createPack } from "./content-packs.js";
import { behindBaseLock } from "./postgres-locks.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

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

it("leaves the App Store's refund cursor for when it can ask for refunds", async () => {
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

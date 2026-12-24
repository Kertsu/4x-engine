import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import { MS_PER_DAY, MS_PER_HOUR } from "@4x-engine/core";
import { jwtVerify } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";

import {
    AppStoreReceiptProvider,
    type AppStoreConfig,
} from "../src/receipt/app-store-receipt-provider.js";
import {
    BUNDLE_ID,
    createChain,
    ISSUER_ID,
    KEY_ID,
    signData,
    signNotice,
    startAppStoreApiStub,
    type Notice,
} from "./app-store-stub.js";

const chain = createChain();
const now = new Date("2026-06-01T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const DAY = MS_PER_DAY;

let apple: Awaited<ReturnType<typeof startAppStoreApiStub>>;

beforeAll(async () => {
    apple = await startAppStoreApiStub(chain, { pageSize: 2 });
});
afterAll(() => apple?.close());
beforeEach(() => {
    apple.notices = [];
    apple.requests.length = 0;
    apple.interfere = () => undefined;
});

const create = (config: Partial<AppStoreConfig> = {}) =>
    new AppStoreReceiptProvider(
        {
            bundleId: BUNDLE_ID,
            sandbox: false,
            testRoot: chain.root.certificate,
            api: apple.config,
            ...config,
        },
        { now: () => now }
    );

/** A notification `signedAt`, about a refund made an hour before. */
function notice(type: string, id: string, signedAt: Date, changes: Partial<Notice> = {}): Notice {
    return {
        type,
        signedAt,
        ...changes,
        transaction: {
            transactionId: id,
            originalTransactionId: id,
            ...(type === "REFUND" && { revocationDate: signedAt.getTime() - MS_PER_HOUR }),
            ...changes.transaction,
        },
    };
}

/** The refund that `notice` tells of. */
const refundOf = (id: string, signedAt: Date) => ({
    transactionId: id,
    voidedAt: new Date(signedAt.getTime() - MS_PER_HOUR),
    signedAt,
});

it("reads every page, and asks as Apple wants to be asked", async () => {
    const ids = ["1", "2", "3", "4", "5"];
    apple.notices = ids.map((id) => notice("REFUND", id, ago(DAY)));

    const listed = await create().listVoided(ago(2 * DAY));

    expect(listed).toEqual(ids.map((id) => refundOf(id, ago(DAY))));
    const refundPages = apple.requests.filter(({ query }) => query.notificationType === "REFUND");
    expect(refundPages.map(({ paginationToken }) => paginationToken)).toEqual([null, "2", "4"]);
    for (const { path, environment, query } of refundPages) {
        expect(path).toBe("POST /inApps/v1/notifications/history");
        expect(environment).toBe("Production");
        // The same on every page.
        expect(query).toEqual({
            startDate: ago(9 * DAY).getTime(),
            endDate: now.getTime(),
            notificationType: "REFUND",
        });
    }

    const tokens = apple.requests.map(({ authorization }) => authorization?.split(" ")[1] ?? "");
    for (const token of tokens) {
        const { payload, protectedHeader } = await jwtVerify(token, apple.publicKey, {
            currentDate: now,
        });
        expect(protectedHeader).toEqual({ alg: "ES256", kid: KEY_ID, typ: "JWT" });
        expect(payload).toEqual({
            iss: ISSUER_ID,
            iat: now.getTime() / 1000,
            exp: now.getTime() / 1000 + 20 * 60,
            aud: "appstoreconnect-v1",
            bid: BUNDLE_ID,
        });
    }
    // A new token for each request: ES256 signs with a random number.
    expect(new Set(tokens).size).toBe(tokens.length);
});

it.each([
    ["the whole history from no cursor", null, 180 * DAY - MS_PER_HOUR],
    ["the whole history from a cursor before it", ago(400 * DAY), 180 * DAY - MS_PER_HOUR],
    ["a week before the cursor", ago(DAY), 8 * DAY],
])("asks for %s", async (_name, since, startsAgo) => {
    await create().listVoided(since);

    expect(apple.requests[0].query.startDate).toBe(ago(startsAgo).getTime());
});

it("lists a refund again that was told before the cursor, and one Apple tells of late", async () => {
    const late = notice("REFUND", "2", ago(MS_PER_HOUR), {
        transaction: { revocationDate: ago(100 * DAY).getTime() },
    });
    apple.notices = [notice("REFUND", "1", ago(6 * DAY)), late];

    expect(await create().listVoided(ago(DAY / 2))).toEqual([
        refundOf("1", ago(6 * DAY)),
        { transactionId: "2", voidedAt: ago(100 * DAY), signedAt: late.signedAt },
    ]);
});

describe("counts", () => {
    it.each(["REVOKE", "CONSUMPTION_REQUEST", "REFUND_DECLINED", "ONE_TIME_CHARGE", "TEST"])(
        "no %s, also when Apple sends one unasked",
        async (type) => {
            const signedPayload = signNotice(chain, notice(type, "1", ago(DAY)));
            apple.notices = [{ signedPayload }];

            expect(await create().listVoided(null)).toEqual([]);
        }
    );

    it.each([
        ["another app", { bundleId: "com.example.other" }],
        ["the sandbox", { environment: "Sandbox" }],
        ["Xcode", { environment: "Xcode" }],
        ["a subscription", { type: "Auto-Renewable Subscription" }],
    ])("no refund of %s", async (_name, transaction) => {
        apple.notices = [notice("REFUND", "1", ago(DAY), { transaction })];

        expect(await create().listVoided(null)).toEqual([]);
    });

    it("a refund without its date from when Apple told of it", async () => {
        apple.notices = [
            notice("REFUND", "1", ago(DAY), { transaction: { revocationDate: undefined } }),
        ];

        expect(await create().listVoided(null)).toEqual([
            { transactionId: "1", voidedAt: ago(DAY), signedAt: ago(DAY) },
        ]);
    });

    it("what happened to a purchase last", async () => {
        apple.notices = [
            notice("REFUND", "8", ago(3 * DAY)),
            notice("REFUND_REVERSED", "8", ago(2 * DAY)),
            notice("REFUND", "20", ago(5 * DAY)),
            notice("REFUND_REVERSED", "20", ago(4 * DAY)),
            notice("REFUND", "20", ago(DAY)),
            notice("REFUND_REVERSED", "30", ago(DAY)),
            notice("REFUND", "40", ago(DAY)),
            notice("REFUND_REVERSED", "40", ago(DAY)),
        ];

        expect(await create().listVoided(null)).toEqual([
            refundOf("20", ago(DAY)),
            { transactionId: "8", reversedAt: ago(2 * DAY) },
            { transactionId: "30", reversedAt: ago(DAY) },
            // Signed at the same moment.
            { transactionId: "40", reversedAt: ago(DAY) },
        ]);
    });
});

/** What no error may hold: the key, the tokens, and what the tests' bad answers say. */
const secrets = () => [
    "Qzvxmarker",
    apple.privateKeyPem.split("\n")[1],
    ...apple.requests.map(({ authorization }) => authorization?.split(" ")[1] ?? "none"),
];

describe("throws, and lists nothing,", () => {
    it.each([
        ["HTTP 401", { status: 401, body: { errorMessage: "Qzvxmarker" } }, "(HTTP 401)"],
        ["HTTP 429", { status: 429, body: {} }, "(HTTP 429)"],
        ["HTTP 500", { status: 500, body: {} }, "(HTTP 500)"],
        ["a redirect", { status: 302, body: {} }, "request failed"],
        ["no page", { body: { Qzvxmarker: true } }, "invalid page"],
        ["a page without its token", { body: { hasMore: true } }, "broke off"],
        ["the same page again", { body: { hasMore: true, paginationToken: "2" } }, "broke off"],
    ])("when the second page is %s", async (_name, answer, message) => {
        apple.notices = ["1", "2", "3"].map((id) => notice("REFUND", id, ago(DAY)));
        apple.interfere = ({ paginationToken }) => (paginationToken ? answer : undefined);

        const error: unknown = await create()
            .listVoided(null)
            .catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain(message);
        for (const secret of secrets()) {
            expect(inspect(error, { depth: 10, showHidden: true })).not.toContain(secret);
        }
    });

    it.each([
        ["signed by nobody Apple knows", () => signNotice(createChain(), refund)],
        [
            "about a transaction signed by nobody Apple knows",
            () =>
                signNotice(chain, refund, {
                    data: {
                        signedTransactionInfo: signData(createChain(), {
                            ...refund.transaction,
                            signedDate: now.getTime(),
                        }),
                    },
                }),
        ],
        ["without a transaction", () => signNotice(chain, refund, { data: {} })],
        ["that is no JWS", () => "Qzvxmarker"],
    ])("for a notification %s", async (_name, sign) => {
        apple.notices = [notice("REFUND", "2", ago(DAY)), { signedPayload: sign() }];

        const error: unknown = await create()
            .listVoided(null)
            .catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(Error);
        expect(inspect(error, { depth: 10, showHidden: true })).not.toContain("Qzvxmarker");
    });

    const refund = notice("REFUND", "1", ago(DAY));
});

it("asks for the sandbox's refunds only while it is on, and apart from paid ones", async () => {
    apple.notices = [
        notice("REFUND", "1", ago(DAY)),
        notice("REFUND", "2", ago(DAY), { environment: "Sandbox" }),
    ];
    const [off, on] = [create(), create({ sandbox: true })];

    expect(off.listSandboxVoided).toBeUndefined();
    expect(await off.listVoided(null)).toEqual([refundOf("1", ago(DAY))]);
    expect(await on.listVoided(null)).toEqual([refundOf("1", ago(DAY))]);
    expect(apple.requests.map(({ environment }) => environment)).not.toContain("Sandbox");

    apple.requests.length = 0;
    expect(await on.listSandboxVoided?.(null)).toEqual([refundOf("2", ago(DAY))]);
    expect(new Set(apple.requests.map(({ environment }) => environment))).toEqual(
        new Set(["Sandbox"])
    );
    expect(apple.requests[0].query.startDate).toBe(ago(30 * DAY - MS_PER_HOUR).getTime());
});

describe("the private key", () => {
    it.each([
        ["a file that isn't there", undefined],
        ["no key", "Qzvxmarker"],
        ["a public key", keyPem("P-256", "public")],
        ["a key of another curve", keyPem("P-384", "private")],
    ])("must not be %s", async (_name, content) => {
        const directory = await mkdtemp(join(tmpdir(), "Qzvxmarker-"));
        onTestFinished(() => rm(directory, { recursive: true, force: true }));
        const privateKeyPath = join(directory, "key.p8");
        if (content !== undefined) {
            await writeFile(privateKeyPath, content);
        }

        const boot = () => create({ api: { ...apple.config, privateKeyPath } });

        expect(boot).toThrow(
            /^APP_STORE_PRIVATE_KEY must be the path of a private key \(\.p8\) from App Store Connect$/
        );
    });
});

function keyPem(namedCurve: string, half: "public" | "private"): string {
    const pair = generateKeyPairSync("ec", { namedCurve });
    const pem =
        half === "public"
            ? pair.publicKey.export({ type: "spki", format: "pem" })
            : pair.privateKey.export({ type: "pkcs8", format: "pem" });

    return String(pem);
}

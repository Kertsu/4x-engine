import { verify } from "node:crypto";

import { addSeconds, SECONDS_PER_DAY } from "@4x-engine/core";
import { expect, it, onTestFinished, vi } from "vitest";

import { GooglePlayReceiptProvider } from "../src/receipt/google-play-receipt-provider.js";
import { purchasesPath, serviceAccountEmail, startGooglePlayStub } from "./google-play-stub.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const accountId = "00000000-0000-4000-8000-000000000001";
const receipt = { productId: "starter.pack", purchaseToken: "purchase/?#token" };
const purchasePath = `${purchasesPath}/products/starter.pack/tokens/purchase%2F%3F%23token`;
const purchase = {
    orderId: "GPA.1234-5678-9012-34567",
    purchaseState: 0,
    productId: "starter.pack",
    obfuscatedExternalAccountId: accountId,
};
const now = new Date("2026-01-01T00:00:00Z");
const clock = { now: () => now };
const token = { access_token: "stub-access-token", expires_in: 3600, token_type: "Bearer" };
const voidsPath = `${purchasesPath}/voidedpurchases`;

it("verifies a purchased SKU using a signed service-account assertion and a read-only lookup", async () => {
    const play = await startGooglePlayStub((request) =>
        request.url.pathname === "/token" ? { body: token } : { body: purchase }
    );
    try {
        const provider = new GooglePlayReceiptProvider(play.config, clock);

        await expect(provider.verify(receipt, accountId)).resolves.toEqual({
            transactionId: "GPA.1234-5678-9012-34567",
            productId: "starter.pack",
            accountId,
            environment: "production",
        });

        expect(play.requests.map(({ method, url }) => [method, url.pathname])).toEqual([
            ["POST", "/token"],
            ["GET", purchasePath],
        ]);
        expect(play.requests[1].authorization).toBe("Bearer stub-access-token");
        const form = new URLSearchParams(play.requests[0].body);
        expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        const [header, payload, signature] = (form.get("assertion") ?? "").split(".");
        expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
            alg: "RS256",
            typ: "JWT",
            kid: "test-key",
        });
        expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toEqual({
            iss: serviceAccountEmail,
            scope: "https://www.googleapis.com/auth/androidpublisher",
            aud: play.config.endpoints.tokenUrl,
            iat: 1767225600,
            exp: 1767229200,
        });
        expect(
            verify(
                "RSA-SHA256",
                Buffer.from(`${header}.${payload}`),
                play.publicKey,
                Buffer.from(signature, "base64url")
            )
        ).toBe(true);
    } finally {
        await play.close();
    }
});

it.each([
    ["an ordinary purchase", undefined, "production"],
    ["a license tester's purchase", 0, "sandbox"],
    ["a promo code", 1, "production"],
    ["a video ad", 2, "production"],
    ["a type the engine doesn't know", "new", "production"],
])("tells the environment of %s", async (_name, purchaseType, environment) => {
    const play = await startGooglePlayStub(({ url }) =>
        url.pathname === "/token" ? { body: token } : { body: { ...purchase, purchaseType } }
    );
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(provider.verify(receipt, accountId)).resolves.toMatchObject({ environment });
});

it("reads all void pages from an hour before the cursor, including earlier voids surfaced late", async () => {
    const play = await startGooglePlayStub(({ url }) => {
        if (url.pathname === "/token") {
            return { body: token };
        }
        if (url.searchParams.get("token") === "next+/=") {
            return {
                body: {
                    voidedPurchases: [{ orderId: "GPA.second", voidedTimeMillis: "1767139199999" }],
                },
            };
        }
        return {
            body: {
                voidedPurchases: [
                    {
                        orderId: "GPA.first",
                        voidedTimeMillis: "1767139200000",
                        purchaseToken: "ignored",
                    },
                ],
                tokenPagination: { nextPageToken: "next+/=" },
            },
        };
    });
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(provider.listVoided(new Date("2025-12-31T00:00:00Z"))).resolves.toEqual([
        { transactionId: "GPA.first", voidedAt: new Date("2025-12-31T00:00:00Z") },
        { transactionId: "GPA.second", voidedAt: new Date("2025-12-30T23:59:59.999Z") },
    ]);
    expect(
        play.requests.map(({ method, url, authorization }) => [method, url.pathname, authorization])
    ).toEqual([
        ["POST", "/token", undefined],
        ["GET", voidsPath, "Bearer stub-access-token"],
        ["GET", voidsPath, "Bearer stub-access-token"],
    ]);
    expect(Object.fromEntries(play.requests[1].url.searchParams)).toEqual({
        startTime: String(Date.parse("2025-12-30T23:00:00Z")),
    });
    expect(Object.fromEntries(play.requests[2].url.searchParams)).toEqual({ token: "next+/=" });
});

it.each([
    ["a pending purchase", { purchaseState: 2 }, "INVALID_RECEIPT"],
    ["a cancelled purchase", { purchaseState: 1 }, "INVALID_RECEIPT"],
    ["an order with the wrong SKU", { productId: "different.pack" }, "INVALID_RECEIPT"],
    ["an order without an ID", { orderId: undefined }, "INVALID_RECEIPT"],
    ["a multi-quantity purchase", { quantity: 2 }, "INVALID_RECEIPT"],
    ["an unbound order", { obfuscatedExternalAccountId: undefined }, "RECEIPT_ACCOUNT_MISMATCH"],
    [
        "another player's order",
        { obfuscatedExternalAccountId: "foreign" },
        "RECEIPT_ACCOUNT_MISMATCH",
    ],
])("rejects %s", async (_name, fields, code) => {
    const play = await startGooglePlayStub(({ url }) =>
        url.pathname === "/token" ? { body: token } : { body: { ...purchase, ...fields } }
    );
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(provider.verify(receipt, accountId)).rejects.toMatchObject({ code });
});

it("rejects client data that cannot identify an exact purchase path without contacting Play", async () => {
    const play = await startGooglePlayStub(() => ({ status: 500, body: {} }));
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(
        provider.verify({ ...receipt, purchaseToken: ".." }, accountId)
    ).rejects.toMatchObject({
        code: "INVALID_RECEIPT",
    });
    await expect(
        provider.verify({ productId: receipt.productId }, accountId)
    ).rejects.toMatchObject({
        code: "INVALID_RECEIPT",
    });
    expect(play.requests).toEqual([]);
});

it("distinguishes a rejected purchase from a publisher outage without exposing the response body", async () => {
    let status = 404;
    const play = await startGooglePlayStub(({ url }) =>
        url.pathname === "/token"
            ? { body: token }
            : { status, body: { detail: receipt.purchaseToken } }
    );
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(provider.verify(receipt, accountId)).rejects.toMatchObject({
        code: "INVALID_RECEIPT",
    });
    status = 503;
    await expect(provider.verify(receipt, accountId)).rejects.toMatchObject({
        message: "Google Play purchase lookup failed (HTTP 503)",
    });
});

it("reuses the bearer token while valid and exchanges a new assertion near expiry", async () => {
    let exchanges = 0;
    const play = await startGooglePlayStub(({ url }) =>
        url.pathname === "/token"
            ? { body: { ...token, access_token: `token-${++exchanges}` } }
            : { body: purchase }
    );
    onTestFinished(() => play.close());
    let time = now;
    const provider = new GooglePlayReceiptProvider(play.config, { now: () => time });

    await provider.verify(receipt, accountId);
    time = new Date("2026-01-01T00:30:00Z");
    await provider.verify(receipt, accountId);
    time = new Date("2026-01-01T00:59:45Z");
    await provider.verify(receipt, accountId);

    expect(
        play.requests
            .filter(({ method }) => method === "GET")
            .map(({ authorization }) => authorization)
    ).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2"]);
});

it("uses Play's available history when there is no usable cursor", async () => {
    const play = await startGooglePlayStub(({ url }) =>
        url.pathname === "/token" ? { body: token } : { body: {} }
    );
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(provider.listVoided(null)).resolves.toEqual([]);
    await expect(provider.listVoided(new Date("2025-11-01T00:00:00Z"))).resolves.toEqual([]);
    // An hour before it, Play shows nothing any more.
    const oldest = addSeconds(clock.now(), -30 * SECONDS_PER_DAY);
    await expect(provider.listVoided(addSeconds(oldest, 3600))).resolves.toEqual([]);
    await expect(provider.listVoided(addSeconds(oldest, 3601))).resolves.toEqual([]);
    expect(
        play.requests.filter(({ method }) => method === "GET").map(({ url }) => url.search)
    ).toEqual(["", "", "", `?startTime=${addSeconds(oldest, 1).getTime()}`]);
});

it("rejects a malformed void page rather than returning partial results", async () => {
    const play = await startGooglePlayStub(({ url }) => {
        if (url.pathname === "/token") {
            return { body: token };
        }
        return url.searchParams.has("token")
            ? {
                  body: {
                      voidedPurchases: [
                          { orderId: "GPA.invalid", voidedTimeMillis: "not a timestamp" },
                      ],
                  },
              }
            : {
                  body: {
                      voidedPurchases: [
                          { orderId: "GPA.valid", voidedTimeMillis: "1767139200000" },
                      ],
                      tokenPagination: { nextPageToken: "page-2" },
                  },
              };
    });
    onTestFinished(() => play.close());
    const provider = new GooglePlayReceiptProvider(play.config, clock);

    await expect(provider.listVoided(null)).rejects.toThrow("invalid voided purchases page");
});

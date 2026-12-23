import { afterEach, describe, expect, it, vi } from "vitest";

import {
    AppStoreReceiptProvider,
    type AppStoreConfig,
} from "../src/receipt/app-store-receipt-provider.js";
import {
    BUNDLE_ID,
    createChain,
    SIGNED_AT,
    signData,
    tamper,
    transactionOf,
} from "./app-store-stub.js";

const accountId = "0000000a-0000-4000-8000-00000000000b";
const chain = createChain();
const testRoot = chain.root.certificate;
const clock = { now: () => SIGNED_AT };
const create = (config: Partial<AppStoreConfig>) =>
    new AppStoreReceiptProvider(
        { bundleId: BUNDLE_ID, sandbox: false, testRoot, ...config },
        clock
    );
const provider = create({});
const withSandbox = create({ sandbox: true });

const receiptOf = (fields?: Record<string, unknown>) => ({
    signedTransaction: signData(chain, transactionOf(accountId, fields)),
});

afterEach(() => vi.unstubAllEnvs());

it("verifies a consumable bought for the account", async () => {
    await expect(provider.verify(receiptOf(), accountId)).resolves.toEqual({
        transactionId: "2000000123456789",
        productId: "starter.pack",
        accountId,
        environment: "production",
    });
});

it("takes the account token in any letter case", async () => {
    const receipt = receiptOf({ appAccountToken: accountId.toUpperCase() });

    await expect(provider.verify(receipt, accountId)).resolves.toMatchObject({ accountId });
});

it.each([
    ["no account token", undefined],
    ["an empty one", ""],
    ["another account's", "00000000-0000-4000-8000-000000000002"],
    ["one with the account's inside", `${accountId}0`],
])("refuses a purchase with %s as another account's", async (_name, appAccountToken) => {
    await expect(provider.verify(receiptOf({ appAccountToken }), accountId)).rejects.toMatchObject({
        code: "RECEIPT_ACCOUNT_MISMATCH",
    });
});

it("tells when Apple refunded the purchase", async () => {
    const receipt = receiptOf({ revocationDate: SIGNED_AT.getTime(), revocationReason: 0 });

    await expect(provider.verify(receipt, accountId)).resolves.toMatchObject({
        transactionId: "2000000123456789",
        voidedAt: SIGNED_AT,
    });
});

it.each([
    ["another app's", { bundleId: "com.example.other" }],
    ["the bundle id in other letters", { bundleId: BUNDLE_ID.toUpperCase() }],
    ["no bundle id", { bundleId: undefined }],
    ["a non-consumable", { type: "Non-Consumable" }],
    ["a subscription", { type: "Auto-Renewable Subscription" }],
    ["no type", { type: undefined }],
    ["several at once", { quantity: 2 }],
    ["none", { quantity: 0 }],
    ["a restored purchase", { originalTransactionId: "2000000000000001" }],
    ["no original transaction", { originalTransactionId: undefined }],
    ["no transaction id", { transactionId: undefined }],
    ["an empty transaction id", { transactionId: "", originalTransactionId: "" }],
    ["a transaction id with a null byte", { transactionId: "1\0", originalTransactionId: "1\0" }],
    ["a number as transaction id", { transactionId: 1, originalTransactionId: 1 }],
    ["no product", { productId: undefined }],
    ["an object as product", { productId: { id: "starter.pack" } }],
    ["an array as account", { appAccountToken: [accountId] }],
    ["a text as refund date", { revocationDate: "yesterday" }],
    ["a refund date past any date", { revocationDate: Number.MAX_SAFE_INTEGER }],
    ["no environment", { environment: undefined }],
])("refuses %s", async (_name, fields) => {
    await expect(withSandbox.verify(receiptOf(fields), accountId)).rejects.toMatchObject({
        code: "INVALID_RECEIPT",
    });
});

describe("the environment", () => {
    it("Sandbox counts only while it is on", async () => {
        const receipt = receiptOf({ environment: "Sandbox" });

        await expect(provider.verify(receipt, accountId)).rejects.toMatchObject({
            code: "INVALID_RECEIPT",
        });
        await expect(withSandbox.verify(receipt, accountId)).resolves.toMatchObject({
            environment: "sandbox",
        });
        await expect(withSandbox.verify(receiptOf(), accountId)).resolves.toMatchObject({
            environment: "production",
        });
    });

    it.each(["Xcode", "LocalTesting", "sandbox", "production", ""])(
        "%j never counts",
        async (environment) => {
            await expect(
                withSandbox.verify(receiptOf({ environment }), accountId)
            ).rejects.toMatchObject({ code: "INVALID_RECEIPT" });
        }
    );
});

it("refuses what isn't a signed transaction, and repeats none of it", async () => {
    const { signedTransaction } = receiptOf();
    const forged = tamper(signedTransaction, { payload: transactionOf("Qzvxmarker") });
    for (const receipt of [
        undefined,
        null,
        signedTransaction,
        [],
        {},
        { signedTransaction: 1 },
        { signedTransaction: "" },
        { signedTransaction: "Qzvxmarker" },
        { signedTransaction, transactionId: "Qzvxmarker" },
        { signedTransaction: forged },
    ]) {
        const error: unknown = await provider.verify(receipt, accountId).catch((reason) => reason);
        expect(error).toMatchObject({ code: "INVALID_RECEIPT" });
        expect(error).not.toHaveProperty("cause");
        expect(String(error)).not.toContain("Qzvxmarker");
    }
});

it("can't ask Apple for refunds without a key for its API", async () => {
    await expect(provider.listVoided(null)).resolves.toBeNull();
    expect(withSandbox.listSandboxVoided).toBeUndefined();
});

it("trusts Apple's root when a test gives none", async () => {
    const untouched = create({ testRoot: undefined });

    await expect(untouched.verify(receiptOf(), accountId)).rejects.toMatchObject({
        code: "INVALID_RECEIPT",
    });
});

it.each(["production", " Production\n"])("trusts no test root with NODE_ENV=%j", (nodeEnv) => {
    vi.stubEnv("NODE_ENV", nodeEnv);

    expect(() => create({})).toThrow("must not be trusted in production");
});

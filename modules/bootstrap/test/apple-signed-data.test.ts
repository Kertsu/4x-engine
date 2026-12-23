import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, onTestFinished } from "vitest";

import { loadAppleRootCertificate } from "../src/receipt/apple-root-certificate.js";
import { AppleSignatureError, verifyAppleSignedData } from "../src/receipt/apple-signed-data.js";
import { hasExtension } from "../src/receipt/certificate-extensions.js";
import {
    createCertificate,
    createChain,
    INTERMEDIATE_MARK,
    SIGNED_AT,
    SIGNER_MARK,
    signData,
    signWithPublicKeyAsSecret,
    tamper,
    x5cOf,
    type CertificateOptions,
} from "./app-store-stub.js";

const chain = createChain();
const { root, intermediate, signer } = chain;
const payload = { signedDate: SIGNED_AT.getTime(), secret: "Qzvxmarker" };
const signedAt = (date: string) => ({ signedDate: new Date(date).getTime() });
const verify = (signedData: string) => verifyAppleSignedData(signedData, root.certificate);

/** Refused with the one error, which says nothing of what was sent. */
async function expectRefused(signedData: string) {
    const error = await verify(signedData).then(
        () => null,
        (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(AppleSignatureError);
    expect(error).toHaveProperty("message", "not signed by the App Store");
    expect(error).not.toHaveProperty("cause");
}

it("reads what the App Store's chain signed", async () => {
    await expect(verify(signData(chain, payload))).resolves.toEqual(payload);
});

it("ignores the header's own keys and other fields", async () => {
    const other = createChain().signer.certificate.publicKey.export({ format: "jwk" });
    const header = { kid: "other", jwk: other, jku: "https://example.com/keys", typ: "JWT" };

    await expect(verify(signData(chain, payload, header))).resolves.toEqual(payload);
});

describe("refuses a signature", () => {
    it("of no algorithm", async () => {
        const x5c = x5cOf(signer, intermediate, root);
        const unsigned = tamper(signData(chain, payload), { header: { alg: "none", x5c } });

        await expectRefused(unsigned);
        await expectRefused(`${unsigned.slice(0, unsigned.lastIndexOf("."))}.`);
    });

    it("of HS256 with the public key as the secret", () =>
        expectRefused(signWithPublicKeyAsSecret(chain, payload)));

    it("of ES384, though the chain is right", () =>
        expectRefused(
            signData(createChain({ root, signer: { curve: "P-384" } }), payload, { alg: "ES384" })
        ));

    it("over another payload", () =>
        expectRefused(
            tamper(signData(chain, payload), { payload: { ...payload, secret: "changed" } })
        ));

    it("by a key other than the first certificate's", () =>
        expectRefused(
            signData(
                { ...chain, signer: { ...signer, privateKey: intermediate.privateKey } },
                payload
            )
        ));
});

describe("refuses a chain", () => {
    it("of other certificates with the same names", () =>
        expectRefused(signData(createChain(), payload)));

    it("of the same names that ends in the real root", async () => {
        const forged = createChain();

        await expectRefused(signData({ ...forged, root }, payload));
        await expectRefused(signData({ ...forged, root, intermediate }, payload));
    });

    it("whose certificates don't name their issuer", async () => {
        const stranger = { name: "Someone Else", privateKey: root.privateKey };
        await expectRefused(
            signData(createChain({ root, intermediate: { issuer: stranger } }), payload)
        );
    });

    it("whose intermediate may not sign certificates", () =>
        expectRefused(signData(createChain({ root, intermediate: { ca: false } }), payload)));

    it.each<
        [
            string,
            { signer?: Partial<CertificateOptions>; intermediate?: Partial<CertificateOptions> },
        ]
    >([
        ["a signer for another purpose", { signer: { mark: "1.2.840.113635.100.6.1.13" } }],
        ["a signer without a mark", { signer: { mark: undefined } }],
        ["the signer's mark in the wrong place", { signer: { misplaceMark: true } }],
        ["a longer id that starts like the mark", { signer: { mark: `${SIGNER_MARK}.1` } }],
        ["another intermediate", { intermediate: { mark: "1.2.840.113635.100.6.2.6" } }],
        ["an intermediate without a mark", { intermediate: { mark: undefined } }],
        [
            "the marks swapped",
            { signer: { mark: INTERMEDIATE_MARK }, intermediate: { mark: SIGNER_MARK } },
        ],
    ])("of the real root with %s", (_name, changes) =>
        expectRefused(signData(createChain({ root, ...changes }), payload))
    );

    it("with a certificate too many, too few, or in another order", async () => {
        for (const certificates of [
            [signer, intermediate, root, root],
            [signer, intermediate, intermediate, root],
            [signer, intermediate],
            [signer, root],
            [signer],
            [],
            [root, intermediate, signer],
            [signer, intermediate, createChain().root],
        ]) {
            await expectRefused(signData(chain, payload, { x5c: x5cOf(...certificates) }));
        }
    });

    it("that isn't the base64 of three certificates", async () => {
        const [first, second, third] = x5cOf(signer, intermediate, root);
        const pem = Buffer.from(signer.certificate.toString()).toString("base64");
        const trailing = Buffer.concat([signer.certificate.raw, Buffer.from("more")]);
        for (const x5c of [
            undefined,
            null,
            first,
            { 0: first, 1: second, 2: third, length: 3 },
            [first, second, 3],
            ["", second, third],
            ["%%%", second, third],
            [`${first.slice(0, 40)}*${first.slice(41)}`, second, third],
            [first.slice(0, 400), second, third],
            [pem, second, third],
            [trailing.toString("base64"), second, third],
        ]) {
            await expectRefused(signData(chain, payload, { x5c }));
        }
    });
});

describe("the certificates' dates", () => {
    const from = new Date("2025-01-01T00:00:00Z");
    const to = new Date("2025-06-01T00:00:00Z");
    const short: Array<[string, typeof chain]> = [
        ["signer", createChain({ root, signer: { from, to } })],
        ["intermediate", createChain({ root, intermediate: { from, to } })],
    ];

    it.each(short)("count when the data was signed, so an old one holds (%s)", async (_n, old) => {
        expect(to.getTime()).toBeLessThan(Date.now());
        for (const date of [
            "2025-01-01T00:00:00Z",
            "2025-03-01T00:00:00Z",
            "2025-06-01T00:00:00Z",
        ]) {
            await expect(verify(signData(old, signedAt(date)))).resolves.toEqual(signedAt(date));
        }
    });

    it.each(short)("refuse data signed before or after them (%s)", async (_name, old) => {
        await expectRefused(signData(old, signedAt("2024-12-31T23:59:59Z")));
        await expectRefused(signData(old, signedAt("2025-06-01T00:00:01Z")));
    });

    it("refuse data signed after the root ran out", async () => {
        const oldRoot = createCertificate({ name: "Old Root", ca: true, from, to });
        const old = createChain({ root: oldRoot });
        const check = (date: string) =>
            verifyAppleSignedData(signData(old, signedAt(date)), oldRoot.certificate);

        await expect(check("2025-03-01T00:00:00Z")).resolves.toBeDefined();
        await expect(check("2025-07-01T00:00:00Z")).rejects.toThrow(AppleSignatureError);
    });

    it("refuse data that doesn't say when it was signed", async () => {
        for (const signedDate of [undefined, null, "1767225600000", 1.5, -1, 1e300, {}]) {
            await expectRefused(signData(chain, { ...payload, signedDate }));
        }
    });
});

it("refuses text that isn't signed data", async () => {
    const signed = signData(chain, payload);
    const [header, body, signature] = signed.split(".");
    for (const text of [
        "",
        ".",
        "..",
        "...",
        "Qzvxmarker",
        `${header}.${body}`,
        `${signed}.${signature}`,
        `%%%.${body}.${signature}`,
        `${header}.${body}.%%%`,
        `${header}.${body}.`,
        `${Buffer.from("[1]").toString("base64url")}.${body}.${signature}`,
        `${Buffer.from("not json").toString("base64url")}.${body}.${signature}`,
        "a".repeat(10_000_000),
    ]) {
        await expectRefused(text);
    }
    for (const value of [null, 1, "text", [payload]]) {
        await expectRefused(signData(chain, value));
    }
});

it("refuses data far longer than Apple's, though it is signed", async () => {
    const padded = (length: number) => signData(chain, { ...payload, padding: "x".repeat(length) });

    await expect(verify(padded(4096))).resolves.toMatchObject(payload);
    await expectRefused(padded(32 * 1024));
});

it("finds an extension by its id only", () => {
    expect(hasExtension(signer.certificate, SIGNER_MARK)).toBe(true);
    expect(hasExtension(signer.certificate, "2.5.29.19")).toBe(true);
    expect(hasExtension(signer.certificate, INTERMEDIATE_MARK)).toBe(false);
    expect(hasExtension(signer.certificate, "1.2.840.10045.4.3.2")).toBe(false);
});

it("trusts the root certificate in the repository", () => {
    expect(loadAppleRootCertificate().subject).toContain("CN=Apple Root CA - G3");
});

it("trusts no file but Apple's root", async () => {
    const directory = await mkdtemp(join(tmpdir(), "apple-root-"));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const file = pathToFileURL(join(directory, "root.cer"));
    const message = "App Store purchases need Apple Root CA - G3";

    expect(() => loadAppleRootCertificate(file)).toThrow(message);
    await writeFile(file, "not a certificate");
    expect(() => loadAppleRootCertificate(file)).toThrow(message);
    await writeFile(
        file,
        createCertificate({ name: "Apple Root CA - G3", ca: true }).certificate.raw
    );
    expect(() => loadAppleRootCertificate(file)).toThrow(message);
});

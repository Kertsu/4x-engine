import {
    createHmac,
    generateKeyPairSync,
    randomBytes,
    randomUUID,
    sign,
    X509Certificate,
    type KeyObject,
} from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

/** Apple's marks on the certificates that sign for the App Store. */
export const SIGNER_MARK = "1.2.840.113635.100.6.11.1";
export const INTERMEDIATE_MARK = "1.2.840.113635.100.6.2.1";

/** When the test chain signs, unless a test says otherwise. */
export const SIGNED_AT = new Date("2026-01-01T00:00:00Z");
export const BUNDLE_ID = "com.example.game";

const SEQUENCE = 0x30;
const CRITICAL = Buffer.from([0x01, 0x01, 0xff]);

/** One DER element. */
function der(tag: number, ...content: Array<Uint8Array>): Buffer {
    const body = Buffer.concat(content);
    if (body.length < 0x80) {
        return Buffer.concat([Buffer.from([tag, body.length]), body]);
    }
    const length = Buffer.from([body.length >> 8, body.length & 0xff]);

    return Buffer.concat([Buffer.from([tag, 0x82]), length, body]);
}

function objectId(id: string): Buffer {
    const [first, second, ...rest] = id.split(".").map(Number);
    const bytes = rest.flatMap((part) => {
        const groups = [part & 0x7f];
        for (let left = part >>> 7; left > 0; left >>>= 7) {
            groups.unshift((left & 0x7f) | 0x80);
        }
        return groups;
    });

    return der(0x06, Buffer.from([first * 40 + second, ...bytes]));
}

const nameOf = (commonName: string) =>
    der(
        SEQUENCE,
        der(0x31, der(SEQUENCE, objectId("2.5.4.3"), der(0x0c, Buffer.from(commonName))))
    );

/** As `YYYYMMDDHHMMSSZ`. */
const timeOf = (date: Date) =>
    der(0x18, Buffer.from(`${date.toISOString().slice(0, 19).replaceAll(/[-:T]/g, "")}Z`));

const ECDSA_SHA256 = der(SEQUENCE, objectId("1.2.840.10045.4.3.2"));

export type TestCertificate = {
    certificate: X509Certificate;
    privateKey: KeyObject;
    name: string;
};

export type CertificateOptions = {
    name: string;
    /** Who signs it; itself by default. */
    issuer?: Pick<TestCertificate, "name" | "privateKey">;
    ca?: boolean;
    /** The id of an extension only Apple uses. */
    mark?: string;
    /** Puts the mark's bytes in the subject key id instead, where they mean nothing. */
    misplaceMark?: boolean;
    from?: Date;
    to?: Date;
    curve?: string;
};

/** A certificate that Node can't make itself, with any marks and dates. */
export function createCertificate({
    name,
    issuer,
    ca = false,
    mark,
    misplaceMark = false,
    from = new Date("2020-01-01T00:00:00Z"),
    to = new Date("2040-01-01T00:00:00Z"),
    curve = "P-256",
}: CertificateOptions): TestCertificate {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: curve });
    const extensions = [
        // Basic constraints: whether it may sign certificates.
        der(
            SEQUENCE,
            objectId("2.5.29.19"),
            CRITICAL,
            der(0x04, der(SEQUENCE, ...(ca ? [CRITICAL] : [])))
        ),
        // Key usage: signing data, and certificates and revocation lists too. Every one has all,
        // so that nothing but the basic constraints says which is an authority.
        der(
            SEQUENCE,
            objectId("2.5.29.15"),
            CRITICAL,
            der(0x04, der(0x03, Buffer.from([0x01, 0x86])))
        ),
    ];
    if (mark && misplaceMark) {
        extensions.push(der(SEQUENCE, objectId("2.5.29.14"), der(0x04, der(0x04, objectId(mark)))));
    } else if (mark) {
        extensions.push(der(SEQUENCE, objectId(mark), der(0x04, der(0x05))));
    }
    const body = der(
        SEQUENCE,
        der(0xa0, der(0x02, Buffer.from([2]))),
        der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(8)])),
        ECDSA_SHA256,
        nameOf(issuer?.name ?? name),
        der(SEQUENCE, timeOf(from), timeOf(to)),
        nameOf(name),
        publicKey.export({ type: "spki", format: "der" }),
        der(0xa3, der(SEQUENCE, ...extensions))
    );
    const signature = sign("sha256", body, issuer?.privateKey ?? privateKey);
    const raw = der(SEQUENCE, body, ECDSA_SHA256, der(0x03, Buffer.from([0]), signature));

    return { certificate: new X509Certificate(raw), privateKey, name };
}

export type TestChain = {
    root: TestCertificate;
    intermediate: TestCertificate;
    signer: TestCertificate;
};

/** A chain like Apple's, with any of its certificates made differently. */
export function createChain(
    changes: {
        root?: TestCertificate;
        intermediate?: Partial<CertificateOptions>;
        signer?: Partial<CertificateOptions>;
    } = {}
): TestChain {
    const root = changes.root ?? createCertificate({ name: "Test Root", ca: true, curve: "P-384" });
    const intermediate = createCertificate({
        name: "Test Intermediate",
        issuer: root,
        ca: true,
        mark: INTERMEDIATE_MARK,
        ...changes.intermediate,
    });
    const signer = createCertificate({
        name: "Test Signer",
        issuer: intermediate,
        mark: SIGNER_MARK,
        ...changes.signer,
    });

    return { root, intermediate, signer };
}

/** The certificates as the header `x5c` carries them. */
export const x5cOf = (...certificates: Array<TestCertificate>) =>
    certificates.map(({ certificate }) => certificate.raw.toString("base64"));

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * `payload` signed as the App Store does, with any header fields replaced. A header that says
 * ES384 gets a signature that is right for it.
 */
export function signData(
    { root, intermediate, signer }: TestChain,
    payload: unknown,
    header: Record<string, unknown> = {}
): string {
    const x5c = x5cOf(signer, intermediate, root);
    const input = `${segment({ alg: "ES256", x5c, ...header })}.${segment(payload)}`;
    const hash = header.alg === "ES384" ? "sha384" : "sha256";
    const signature = sign(hash, Buffer.from(input), {
        key: signer.privateKey,
        dsaEncoding: "ieee-p1363",
    });

    return `${input}.${signature.toString("base64url")}`;
}

/** Says it is HS256, signed with the signer's public key as the secret. */
export function signWithPublicKeyAsSecret(chain: TestChain, payload: unknown): string {
    const x5c = x5cOf(chain.signer, chain.intermediate, chain.root);
    const input = `${segment({ alg: "HS256", x5c })}.${segment(payload)}`;
    const secret = chain.signer.certificate.publicKey.export({ type: "spki", format: "pem" });

    return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}

/** Replaces parts of a signed text and leaves its signature. */
export function tamper(
    signedData: string,
    { header, payload, signature }: { header?: unknown; payload?: unknown; signature?: string }
): string {
    const [oldHeader, oldPayload, oldSignature] = signedData.split(".");

    return [
        header === undefined ? oldHeader : segment(header),
        payload === undefined ? oldPayload : segment(payload),
        signature ?? oldSignature,
    ].join(".");
}

/** A purchase of one consumable, as Apple's docs describe the transaction's payload. */
export function transactionOf(accountId: string, fields: Record<string, unknown> = {}) {
    return {
        transactionId: "2000000123456789",
        originalTransactionId: "2000000123456789",
        bundleId: BUNDLE_ID,
        productId: "starter.pack",
        purchaseDate: SIGNED_AT.getTime(),
        originalPurchaseDate: SIGNED_AT.getTime(),
        quantity: 1,
        type: "Consumable",
        appAccountToken: accountId,
        inAppOwnershipType: "PURCHASED",
        signedDate: SIGNED_AT.getTime(),
        environment: "Production",
        transactionReason: "PURCHASE",
        storefront: "USA",
        storefrontId: "143441",
        price: 4990,
        currency: "USD",
        ...fields,
    };
}

export const ISSUER_ID = "57246542-96fe-1a63-e053-0824d011072a";
export const KEY_ID = "2X9R4HXF34";

type AppleEnvironment = "Production" | "Sandbox";

/** What the App Store told, or tried to tell, the game's server. */
export type Notice = {
    type: string;
    signedAt: Date;
    environment?: AppleEnvironment;
    transaction: Record<string, unknown>;
};

/** A notification as Apple signs it, with the transaction signed inside. */
export function signNotice(chain: TestChain, notice: Notice, fields: object = {}): string {
    const { type, signedAt, environment = "Production", transaction } = notice;
    const signedDate = signedAt.getTime();
    const signedTransactionInfo = signData(chain, {
        ...transactionOf("0000000a-0000-4000-8000-00000000000b"),
        environment,
        ...transaction,
        signedDate,
    });

    return signData(chain, {
        notificationType: type,
        notificationUUID: randomUUID(),
        version: "2.0",
        signedDate,
        data: { bundleId: BUNDLE_ID, environment, signedTransactionInfo },
        ...fields,
    });
}

export type HistoryRequest = {
    environment: AppleEnvironment;
    path: string;
    authorization: string | undefined;
    paginationToken: string | null;
    query: { startDate: number; endDate: number; notificationType: string };
};

/** What the stub answers instead of the history: "hang" for never, nothing for the history. */
type Interference = { status?: number; body?: unknown } | "hang" | undefined;

/**
 * A server that keeps `notices` as Apple's "Get Notification History" does: by environment, by
 * type and by the time they were signed, `pageSize` to a page.
 */
export async function startAppStoreApiStub(chain: TestChain, { pageSize = 20 } = {}) {
    const directory = await mkdtemp(join(tmpdir(), "app-store-stub-"));
    const privateKeyPath = join(directory, "AuthKey.p8");
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const privateKeyPem = String(privateKey.export({ type: "pkcs8", format: "pem" }));
    await writeFile(privateKeyPath, privateKeyPem, { mode: 0o600 });

    const stub = {
        notices: [] as Array<Notice | { signedPayload: string }>,
        requests: [] as Array<HistoryRequest>,
        interfere: (_request: HistoryRequest): Interference => undefined,
    };

    const history = ({ environment, query, paginationToken }: HistoryRequest) => {
        const found = stub.notices.filter(
            (notice) =>
                "signedPayload" in notice ||
                ((notice.environment ?? "Production") === environment &&
                    notice.type === query.notificationType &&
                    notice.signedAt.getTime() >= query.startDate &&
                    notice.signedAt.getTime() <= query.endDate)
        );
        const from = Number(paginationToken ?? 0);
        const next = from + pageSize;
        const hasMore = next < found.length;

        return {
            notificationHistory: found.slice(from, next).map((notice) => ({
                signedPayload:
                    "signedPayload" in notice ? notice.signedPayload : signNotice(chain, notice),
                sendAttempts: [],
            })),
            hasMore,
            ...(hasMore ? { paginationToken: String(next) } : {}),
        };
    };
    const server = createServer((request, response) => {
        void text(request)
            .then((body) => {
                const url = new URL(request.url ?? "/", "http://stub");
                const [, environment, ...path] = url.pathname.split("/");
                const entry: HistoryRequest = {
                    environment: environment === "Sandbox" ? "Sandbox" : "Production",
                    path: `${request.method} /${path.join("/")}`,
                    authorization: request.headers.authorization,
                    paginationToken: url.searchParams.get("paginationToken"),
                    query: JSON.parse(body),
                };
                stub.requests.push(entry);
                const interference = stub.interfere(entry);
                if (interference === "hang") {
                    return;
                }
                response.writeHead(interference?.status ?? 200, {
                    "content-type": "application/json",
                });
                response.end(JSON.stringify(interference?.body ?? history(entry)));
            })
            .catch(() => response.destroy());
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
        throw new Error("App Store stub did not listen on a TCP port");
    }
    const origin = `http://127.0.0.1:${address.port}`;

    return Object.assign(stub, {
        config: {
            issuerId: ISSUER_ID,
            keyId: KEY_ID,
            privateKeyPath,
            baseUrls: { Production: `${origin}/Production/`, Sandbox: `${origin}/Sandbox/` },
        },
        publicKey,
        privateKeyPem,
        async close() {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await rm(directory, { recursive: true, force: true });
        },
    });
}

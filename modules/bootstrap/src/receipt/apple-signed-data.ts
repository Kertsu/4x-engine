import { X509Certificate } from "node:crypto";

import { compactVerify, decodeProtectedHeader } from "jose";
import { z } from "zod";

import { hasExtension } from "./certificate-extensions.js";

/** The one algorithm Apple signs with. What the data names itself is only compared with it. */
const ALGORITHM = "ES256";

/** Several times what Apple sends, about 6 KiB with its three certificates. */
const MAX_SIGNED_DATA_LENGTH = 32 * 1024;

/** Apple's marks for what a certificate is for. Its root signs for many other purposes too. */
const RECEIPT_SIGNING_EXTENSION = "1.2.840.113635.100.6.11.1";
const DEVELOPER_RELATIONS_EXTENSION = "1.2.840.113635.100.6.2.1";

/** The signing certificate, Apple's intermediate and Apple's root: exactly these, in this order. */
const HeaderSchema = z.object({
    x5c: z.tuple([z.base64(), z.base64(), z.base64()]),
});
/** All signed data of the App Store says when it was signed, in milliseconds. */
const PayloadSchema = z.looseObject({ signedDate: z.int().positive() });

/**
 * The payload of data that Apple's App Store signed: a compact JWS, as StoreKit 2 gives an app for
 * a transaction and the App Store sends to a server. Works offline: the data brings its
 * certificates, and they must lead to `root`.
 *
 * It holds when
 * - the JWS is signed with ES256 by the first certificate;
 * - there are exactly three certificates, each signed by the next one, which may sign others;
 * - the last is `root`, byte for byte;
 * - the first and second have Apple's marks for signing receipts and for developer relations;
 * - all three were valid at the payload's `signedDate`. Not now: an app sends a transaction it
 *   couldn't deliver again as it was signed, perhaps after the certificate has run out, and the
 *   player paid all the same. The date is Apple's own word, since the signature covers it.
 *
 * Whether a certificate was revoked isn't asked, which would take a request to Apple each time.
 *
 * Throws an error that repeats nothing of the data when any of it doesn't hold. The payload is
 * checked for `signedDate` only.
 */
export async function verifyAppleSignedData(
    signedData: string,
    root: X509Certificate
): Promise<Record<string, unknown>> {
    if (signedData.length > MAX_SIGNED_DATA_LENGTH) {
        throw new AppleSignatureError();
    }

    try {
        const { x5c } = HeaderSchema.parse(decodeProtectedHeader(signedData));
        const chain = x5c.map(parseCertificate);
        const [signer, intermediate] = chain;
        requireChain(signer, intermediate, chain[2], root);

        const { payload } = await compactVerify(signedData, signer.publicKey, {
            algorithms: [ALGORITHM],
        });
        const data = PayloadSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
        const signedAt = new Date(data.signedDate);
        mustHold(chain.every((certificate) => wasValidAt(certificate, signedAt)));

        return data;
    } catch {
        // The errors of the parsers carry parts of the data: none of them goes on.
        throw new AppleSignatureError();
    }
}

/** The data isn't signed by the App Store, or can't be read. */
export class AppleSignatureError extends Error {
    constructor() {
        super("not signed by the App Store");
    }
}

/** A certificate in base64 of its DER, and of nothing more, such as PEM or a second one. */
function parseCertificate(base64: string): X509Certificate {
    const der = Buffer.from(base64, "base64");
    const certificate = new X509Certificate(der);
    mustHold(certificate.raw.equals(der));

    return certificate;
}

function requireChain(
    signer: X509Certificate,
    intermediate: X509Certificate,
    last: X509Certificate,
    root: X509Certificate
): void {
    mustHold(last.raw.equals(root.raw));
    mustHold(isIssuedBy(intermediate, root));
    mustHold(isIssuedBy(signer, intermediate));
    mustHold(hasExtension(intermediate, DEVELOPER_RELATIONS_EXTENSION));
    mustHold(hasExtension(signer, RECEIPT_SIGNING_EXTENSION));
}

/** Whether `issuer` may sign certificates, is the one `certificate` names, and signed it. */
function isIssuedBy(certificate: X509Certificate, issuer: X509Certificate): boolean {
    return issuer.ca && certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey);
}

function wasValidAt({ validFromDate, validToDate }: X509Certificate, at: Date): boolean {
    return validFromDate <= at && at <= validToDate;
}

function mustHold(holds: boolean): void {
    if (!holds) {
        throw new AppleSignatureError();
    }
}

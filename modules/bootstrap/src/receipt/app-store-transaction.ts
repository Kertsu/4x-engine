import { z } from "zod";

/** StoreKit's `Transaction.id` is a UInt64, which has at most 20 digits. */
export const TransactionId = z.string().regex(/^\d{1,20}$/u);

/** A time as Apple writes it, in milliseconds. */
export const AppleTime = z
    .int()
    .transform((millis) => new Date(millis))
    .pipe(z.date());

/** What Apple calls its environments in signed data. */
export const APPLE_PRODUCTION = "Production";
export const APPLE_SANDBOX = "Sandbox";

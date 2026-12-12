export type Scout = {
    id: string;
    senderColonyId: string;
    targetColonyId: string;
    startedAt: Date;
    arrivesAt: Date;
    returnsAt: Date;
    recalledAt: Date | null;
};

export function isScoutOut(scout: Scout, now: Date): boolean {
    return scout.startedAt <= now && now < scout.returnsAt;
}

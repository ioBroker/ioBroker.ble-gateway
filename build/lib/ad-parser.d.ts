/** The parts of an advertisement that come from its payload. */
export interface ParsedAdvertisementData {
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    /** The last manufacturer data block. */
    manufacturerData?: Buffer;
    /** All manufacturer data blocks in the order received, only if there are several. See packetsOf(). */
    manufacturerDataBlocks?: Buffer[];
    serviceData?: {
        uuid: string;
        data: Buffer;
    }[];
}
/**
 * Parses the AD structures of an advertisement.
 *
 * @param raw the AD structures as received
 */
export declare function parseAdvertisementData(raw: Buffer): ParsedAdvertisementData;
/**
 * The packets subscribers get for a received advertisement: one per manufacturer data
 * block, in the order received, each with everything else the advertisement says. A
 * subscriber then finds its block in `manufacturerData`, wherever it stood.
 *
 * @param adv the advertisement as received
 */
export declare function packetsOf<T extends ParsedAdvertisementData>(adv: T): Omit<T, 'manufacturerDataBlocks'>[];

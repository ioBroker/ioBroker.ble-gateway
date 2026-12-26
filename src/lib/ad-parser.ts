// Parses the raw payload of a BLE advertisement (a sequence of AD structures,
// Bluetooth Core Specification Supplement, Part A) into the fields the scanner
// takes from noble, so an advertisement a remote radio received as bytes looks
// exactly like one the own controller received.
//
// The payload may be the advertisement and the scan response concatenated.
// Malformed trailing data is ignored, everything parsed up to that point is
// returned. Like noble, the last manufacturer data block is `manufacturerData`
// and both name types set `localName`. Unlike noble, the other manufacturer data
// blocks are not lost (a Govee H5075 sends its measurement, then an iBeacon):
// packetsOf() makes one packet of each.
//
// From ioBroker.ble2's `src/lib/ad-parser.ts` (MIT), as is the one of ioBroker.ble.
// ioBroker.ble has only the last block.

/** The parts of an advertisement that come from its payload. */
export interface ParsedAdvertisementData {
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    /** The last manufacturer data block. */
    manufacturerData?: Buffer;
    /** All manufacturer data blocks in the order received, only if there are several. See packetsOf(). */
    manufacturerDataBlocks?: Buffer[];
    serviceData?: { uuid: string; data: Buffer }[];
}

/**
 * Parses the AD structures of an advertisement.
 *
 * @param raw the AD structures as received
 */
export function parseAdvertisementData(raw: Buffer): ParsedAdvertisementData {
    const serviceUuids: string[] = [];
    const serviceData: { uuid: string; data: Buffer }[] = [];
    let localName: string | undefined;
    let txPowerLevel: number | undefined;
    const manufacturerBlocks: Buffer[] = [];

    let offset = 0;
    while (offset < raw.length) {
        const length = raw[offset];
        // A length of 0 marks the end of the significant part
        if (length === 0) {
            break;
        }
        // The structure must fit into the remaining data
        if (offset + 1 + length > raw.length) {
            break;
        }

        const type = raw[offset + 1];
        const data = raw.subarray(offset + 2, offset + 1 + length);
        offset += 1 + length;

        switch (type) {
            case 0x02: // Incomplete list of 16 bit service UUIDs
            case 0x03: // Complete list of 16 bit service UUIDs
                addUuids(serviceUuids, data, 2);
                break;
            case 0x04: // Incomplete list of 32 bit service UUIDs
            case 0x05: // Complete list of 32 bit service UUIDs
                addUuids(serviceUuids, data, 4);
                break;
            case 0x06: // Incomplete list of 128 bit service UUIDs
            case 0x07: // Complete list of 128 bit service UUIDs
                addUuids(serviceUuids, data, 16);
                break;

            case 0x08: // Shortened local name
            case 0x09: // Complete local name
                localName = data.toString('utf8');
                break;

            case 0x0a: // TX power level
                if (data.length >= 1) {
                    txPowerLevel = data.readInt8(0);
                }
                break;

            case 0x16: // Service data, 16 bit UUID
                addServiceData(serviceData, data, 2);
                break;
            case 0x20: // Service data, 32 bit UUID
                addServiceData(serviceData, data, 4);
                break;
            case 0x21: // Service data, 128 bit UUID
                addServiceData(serviceData, data, 16);
                break;

            case 0xff: // Manufacturer specific data
                // Copy, so the result does not keep the whole input alive
                manufacturerBlocks.push(Buffer.from(data));
                break;
        }
    }

    const result: ParsedAdvertisementData = {};
    if (localName) {
        result.localName = localName;
    }
    if (txPowerLevel !== undefined) {
        result.txPowerLevel = txPowerLevel;
    }
    if (serviceUuids.length) {
        result.serviceUuids = serviceUuids;
    }
    if (manufacturerBlocks.length) {
        result.manufacturerData = manufacturerBlocks[manufacturerBlocks.length - 1];
    }
    if (manufacturerBlocks.length > 1) {
        result.manufacturerDataBlocks = manufacturerBlocks;
    }
    if (serviceData.length) {
        result.serviceData = serviceData;
    }
    return result;
}

/**
 * The packets subscribers get for a received advertisement: one per manufacturer data
 * block, in the order received, each with everything else the advertisement says. A
 * subscriber then finds its block in `manufacturerData`, wherever it stood.
 *
 * @param adv the advertisement as received
 */
export function packetsOf<T extends ParsedAdvertisementData>(adv: T): Omit<T, 'manufacturerDataBlocks'>[] {
    const { manufacturerDataBlocks, ...packet } = adv;
    return manufacturerDataBlocks
        ? manufacturerDataBlocks.map(manufacturerData => ({ ...packet, manufacturerData }))
        : [packet];
}

// UUIDs are transmitted in little endian, the string form is big endian, in
// lower case without dashes ("fe95", "0000fe9500001000800000805f9b34fb").
function uuidToString(bytes: Buffer): string {
    return Buffer.from(bytes).reverse().toString('hex');
}

function addUuids(target: string[], data: Buffer, uuidLength: number): void {
    for (let i = 0; i + uuidLength <= data.length; i += uuidLength) {
        const uuid = uuidToString(data.subarray(i, i + uuidLength));
        if (!target.includes(uuid)) {
            target.push(uuid);
        }
    }
}

function addServiceData(target: { uuid: string; data: Buffer }[], data: Buffer, uuidLength: number): void {
    if (data.length < uuidLength) {
        return;
    }
    target.push({
        uuid: uuidToString(data.subarray(0, uuidLength)),
        data: Buffer.from(data.subarray(uuidLength)),
    });
}

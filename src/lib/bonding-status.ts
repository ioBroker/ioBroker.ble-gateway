// Read-only local BlueZ status. Do not start a scan, open a GATT link,
// change the controller configuration or register an agent here.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export type BondingStatus = { ok: true; paired: boolean; bonded: boolean } | { error: string; code: string };

type ReadProperties = (path: string) => Promise<string>;

async function readProperties(path: string): Promise<string> {
    const get = async (property: string): Promise<string> => {
        // Explicit Properties.Get + --auto-start=no: never start bluetoothd as a
        // side-effect of the query (important when the HCI user channel is used).
        const { stdout } = await exec(
            'busctl',
            [
                '--system',
                '--auto-start=no',
                'call',
                'org.bluez',
                path,
                'org.freedesktop.DBus.Properties',
                'Get',
                'ss',
                'org.bluez.Device1',
                property,
            ],
            { timeout: 3000, maxBuffer: 1024 },
        );
        return stdout.trim();
    };
    return (await Promise.all([get('Paired'), get('Bonded')])).join('\n');
}

/** Missing BlueZ/device/property or inaccessible system bus means unknown, not unpaired. */
export async function bondingStatus(
    hci: number,
    address: unknown,
    getProperties: ReadProperties = readProperties,
): Promise<BondingStatus> {
    if (typeof address !== 'string' || !/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i.test(address)) {
        return { error: 'Invalid Bluetooth address', code: 'INVALID_ADDRESS' };
    }
    if (!Number.isSafeInteger(hci) || hci < 0) {
        return { error: 'Local Bluetooth controller unavailable', code: 'BONDING_UNAVAILABLE' };
    }
    const path = `/org/bluez/hci${hci}/dev_${address.toUpperCase().replace(/:/g, '_')}`;
    try {
        const output = (await getProperties(path)).trim().split(/\r?\n/);
        if (output.length === 2 && output.every(line => /^v b (true|false)$/.test(line))) {
            return { ok: true, paired: output[0] === 'v b true', bonded: output[1] === 'v b true' };
        }
    } catch {
        // BlueZ is not present, the device is unknown or the process lacks permission.
    }
    return { error: 'BlueZ pairing status unavailable', code: 'BONDING_UNAVAILABLE' };
}

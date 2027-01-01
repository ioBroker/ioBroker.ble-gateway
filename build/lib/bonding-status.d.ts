export type BondingStatus = {
    ok: true;
    paired: boolean;
    bonded: boolean;
} | {
    error: string;
    code: string;
};
type ReadProperties = (path: string) => Promise<string>;
/** Missing BlueZ/device/property or inaccessible system bus means unknown, not unpaired. */
export declare function bondingStatus(hci: number, address: unknown, getProperties?: ReadProperties): Promise<BondingStatus>;
export {};

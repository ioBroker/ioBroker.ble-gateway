import type { AdapterTimers } from './timers';
interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}
/** Normalised advertisement, binary fields kept as Buffers (converted to HEX later). */
export interface Advertisement {
    address: string;
    addressType: string;
    rssi: number;
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    manufacturerData?: Buffer;
    /** All manufacturer data blocks if one advertisement has several; subscribers get a packet for each (packetsOf). */
    manufacturerDataBlocks?: Buffer[];
    serviceData?: {
        uuid: string;
        data: Buffer;
    }[];
}
/** Receives every advertisement while scanning, plus noble's peripheral object for it. */
export type AdvertisementHandler = (adv: Advertisement, peripheral: any) => void;
export declare class BleScanner {
    private readonly noble;
    private readonly log;
    private readonly timers;
    private readonly onScanningChange?;
    private scanning;
    private reportedScanning;
    private reportedRefusal;
    private wanted;
    private suspendCount;
    private pausedLogged;
    private ops;
    private onAdv;
    private onDiscover;
    private scanStartedAt;
    private lastAdvAt;
    private enableStatus;
    private watchedHci;
    /**
     * @param noble noble instance
     * @param log logger
     * @param timers timers of the adapter
     * @param onScanningChange called after the scan started or stopped for whatever reason, e.g. when it
     * runs again after a power loss. Not called for a stop that the same step undoes (restart).
     * Also called when the controller refuses the scan or accepts it again, see refusedStatus().
     */
    constructor(noble: any, log: MinimalLogger, timers: AdapterTimers, onScanningChange?: () => void);
    getPowerState(): string;
    isPoweredOn(): boolean;
    isScanning(): boolean;
    waitPoweredOn(timeoutMs?: number): Promise<void>;
    isSuspended(): boolean;
    /**
     * How long the running scan has delivered no advertisement at all, in ms
     * (0 while not scanning).
     */
    silentMs(): number;
    /**
     * HCI status with which the controller refused to scan although noble
     * believes it scans; undefined if it did not refuse. noble takes the answer
     * to the "scan disable" it sends first for the start of the scan and ignores
     * an error of the "scan enable" that follows.
     */
    refusedStatus(): number | undefined;
    /** Stop and start the running scan again (no-op if it is not running). */
    restart(): Promise<void>;
    /**
     * Want continuous scanning. `allowDuplicates=true` so repeated advertisements
     * from the same device keep flowing — essential for streaming sensors/beacons.
     * Resolves once the scan runs (or stays paused while suspended).
     */
    start(onAdvertisement: AdvertisementHandler): Promise<void>;
    /** No longer want scanning. The HCI socket stays bound but idle. */
    stop(): Promise<void>;
    /** Pause scanning (nestable). Resolves once the scan has actually stopped. */
    suspend(): Promise<void>;
    /** Undo one suspend(). Scanning resumes when the last suspend is undone and it is still wanted. */
    resume(): Promise<void>;
    private reconcile;
    private enqueue;
    private reportScanning;
    private watchEnableStatus;
    private sync;
    private handleExternalScanStop;
    private doStart;
    private detachDiscover;
    private doStop;
}
export {};

// Generic continuous BLE advertisement scanner — a thin wrapper around
// @stoprocent/noble. Owns nothing battery- or device-specific; it just turns
// the noble `discover` stream into normalised advertisement objects.
//
// noble holds native HCI socket state, so exactly one of these should exist per
// process. Scanning is started lazily by the gateway (only once a subscriber
// exists) and stopped when the last subscriber leaves.
//
// The scanner keeps a *desired* state instead of executing start/stop blindly:
//   scan  ⇔  wanted (start() vs. stop())  &&  not suspended (suspend()/resume())
// Every call queues a reconcile step; the steps run strictly one after another.
// suspend()/resume() exist because noble's connect() stops a running scan and
// never restarts it — the GATT proxy pauses the scan around each connect and
// the scanner brings it back afterwards. If noble stops the scan on its own,
// or the controller comes back after a power loss, the scanner reconciles too.

import type { AdapterTimers } from './timers';

interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}

/** Normalised advertisement, binary fields kept as Buffers (converted to HEX later). */
export interface Advertisement {
    address: string; // lowercased MAC
    addressType: string;
    rssi: number;
    connectable?: boolean;
    localName?: string;
    txPowerLevel?: number;
    serviceUuids?: string[];
    manufacturerData?: Buffer;
    /** All manufacturer data blocks if one advertisement has several; subscribers get a packet for each (packetsOf). */
    manufacturerDataBlocks?: Buffer[];
    serviceData?: { uuid: string; data: Buffer }[];
}

/** Receives every advertisement while scanning, plus noble's peripheral object for it. */
export type AdvertisementHandler = (adv: Advertisement, peripheral: any) => void;

export class BleScanner {
    private readonly noble: any;
    private readonly log: MinimalLogger;
    private readonly timers: AdapterTimers;
    private readonly onScanningChange?: () => void;
    private scanning = false;
    // What onScanningChange was last called for.
    private reportedScanning = false;
    private reportedRefusal: number | undefined;
    private wanted = false;
    private suspendCount = 0;
    // The last stop was a pause (suspend) — the next start is logged as "resumed".
    private pausedLogged = false;
    // Reconcile steps run strictly one after another, so concurrent callers can
    // neither start noble twice nor leave a scan running.
    private ops: Promise<void> = Promise.resolve();
    private onAdv: AdvertisementHandler | null = null;
    private onDiscover: ((p: any) => void) | null = null;
    // For the watchdog: when the current scan started and when the last advertisement came.
    private scanStartedAt = 0;
    private lastAdvAt = 0;
    // HCI status of the last "scan enable" command since the scan was started.
    private enableStatus = 0;
    private watchedHci: unknown;

    /**
     * @param noble noble instance
     * @param log logger
     * @param timers timers of the adapter
     * @param onScanningChange called after the scan started or stopped for whatever reason, e.g. when it
     * runs again after a power loss. Not called for a stop that the same step undoes (restart).
     * Also called when the controller refuses the scan or accepts it again, see refusedStatus().
     */
    public constructor(noble: any, log: MinimalLogger, timers: AdapterTimers, onScanningChange?: () => void) {
        this.noble = noble;
        this.log = log;
        this.timers = timers;
        this.onScanningChange = onScanningChange;
        if (typeof noble?.on === 'function') {
            // noble stops the scan by itself before every connect (and on some
            // controller errors) without telling us — bring it back if wanted.
            noble.on('scanStop', () => this.handleExternalScanStop());
            noble.on('stateChange', (s: string) => {
                if (s === 'poweredOn') {
                    void this.reconcile();
                } else if (this.scanning) {
                    this.scanning = false;
                    this.detachDiscover();
                    this.reportScanning();
                }
            });
        }
    }

    public getPowerState(): string {
        return this.noble._state || this.noble.state || 'unknown';
    }

    public isPoweredOn(): boolean {
        return this.getPowerState() === 'poweredOn';
    }

    public isScanning(): boolean {
        return this.scanning;
    }

    public async waitPoweredOn(timeoutMs = 15000): Promise<void> {
        if (typeof this.noble?.on !== 'function') {
            throw new Error('Bluetooth binding not initialised correctly');
        }
        if (this.isPoweredOn()) {
            return;
        }
        await new Promise<void>((resolve, reject) => {
            let onState: ((s: string) => void) | null = null;
            const safeRemove = (): void => {
                try {
                    if (typeof this.noble.removeListener === 'function' && onState) {
                        this.noble.removeListener('stateChange', onState);
                    }
                } catch {
                    // ignore
                }
            };
            const timer = this.timers.setTimeout(() => {
                safeRemove();
                reject(new Error(`Bluetooth adapter not powered on (state=${this.getPowerState()})`));
            }, timeoutMs);
            onState = (s: string): void => {
                if (s === 'poweredOn') {
                    this.timers.clearTimeout(timer);
                    safeRemove();
                    resolve();
                }
            };
            try {
                this.noble.on('stateChange', onState);
            } catch (e) {
                this.timers.clearTimeout(timer);
                reject(e instanceof Error ? e : new Error(String(e)));
            }
        });
    }

    public isSuspended(): boolean {
        return this.suspendCount > 0;
    }

    /**
     * How long the running scan has delivered no advertisement at all, in ms
     * (0 while not scanning).
     */
    public silentMs(): number {
        if (!this.scanning) {
            return 0;
        }
        return Date.now() - Math.max(this.scanStartedAt, this.lastAdvAt);
    }

    /**
     * HCI status with which the controller refused to scan although noble
     * believes it scans; undefined if it did not refuse. noble takes the answer
     * to the "scan disable" it sends first for the start of the scan and ignores
     * an error of the "scan enable" that follows.
     */
    public refusedStatus(): number | undefined {
        return this.scanning && this.enableStatus ? this.enableStatus : undefined;
    }

    /** Stop and start the running scan again (no-op if it is not running). */
    public restart(): Promise<void> {
        return this.enqueue(async () => {
            if (this.scanning) {
                await this.doStop();
            }
            await this.sync();
        });
    }

    /**
     * Want continuous scanning. `allowDuplicates=true` so repeated advertisements
     * from the same device keep flowing — essential for streaming sensors/beacons.
     * Resolves once the scan runs (or stays paused while suspended).
     */
    public start(onAdvertisement: AdvertisementHandler): Promise<void> {
        this.onAdv = onAdvertisement;
        this.wanted = true;
        return this.reconcile();
    }

    /** No longer want scanning. The HCI socket stays bound but idle. */
    public stop(): Promise<void> {
        this.wanted = false;
        return this.reconcile();
    }

    /** Pause scanning (nestable). Resolves once the scan has actually stopped. */
    public suspend(): Promise<void> {
        this.suspendCount++;
        return this.reconcile();
    }

    /** Undo one suspend(). Scanning resumes when the last suspend is undone and it is still wanted. */
    public resume(): Promise<void> {
        if (this.suspendCount > 0) {
            this.suspendCount--;
        }
        return this.reconcile();
    }

    private reconcile(): Promise<void> {
        return this.enqueue(() => this.sync());
    }

    private enqueue(step: () => Promise<void>): Promise<void> {
        // Run after the previous step, whether it succeeded or failed.
        const run = this.ops.then(step, step).finally(() => this.reportScanning());
        this.ops = run.catch(() => undefined);
        return run;
    }

    private reportScanning(): void {
        const refusal = this.refusedStatus();
        if (this.reportedScanning !== this.scanning || this.reportedRefusal !== refusal) {
            this.reportedScanning = this.scanning;
            this.reportedRefusal = refusal;
            this.onScanningChange?.();
        }
    }

    // noble creates its HCI layer late, so this is called before every start.
    private watchEnableStatus(): void {
        const hci = this.noble._bindings?._hci;
        if (typeof hci?.on !== 'function' || hci === this.watchedHci) {
            return;
        }
        this.watchedHci = hci;
        hci.on('leScanEnableSet', (status: number) => {
            this.enableStatus = status;
            // While the scan is stopped or started, the step reports at its end.
            if (this.scanning) {
                this.reportScanning();
            }
        });
    }

    private async sync(): Promise<void> {
        const shouldScan = this.wanted && this.suspendCount === 0;
        if (shouldScan && !this.scanning) {
            await this.doStart();
        } else if (!shouldScan && this.scanning) {
            await this.doStop();
        }
    }

    private handleExternalScanStop(): void {
        if (!this.scanning) {
            return; // our own doStop() — it cleared the flag before stopping
        }
        this.scanning = false;
        this.detachDiscover();
        this.log.debug('BLE scan was stopped by the stack — reconciling');
        void this.reconcile();
    }

    private async doStart(): Promise<void> {
        if (!this.isPoweredOn()) {
            // No waiting here: that would block every queued step. The
            // stateChange listener reconciles once the controller is back.
            throw new Error(`Bluetooth adapter not powered on (state=${this.getPowerState()})`);
        }
        this.onDiscover = (p: any): void => {
            this.lastAdvAt = Date.now();
            const cb = this.onAdv;
            if (!cb) {
                return;
            }
            const addr = (p.address || '').toLowerCase();
            if (!addr) {
                return;
            }
            const a = p.advertisement || {};
            const serviceData = Array.isArray(a.serviceData)
                ? a.serviceData.map((sd: any) => ({
                      uuid: String(sd.uuid),
                      data: Buffer.isBuffer(sd.data) ? sd.data : Buffer.from(sd.data || []),
                  }))
                : undefined;
            cb(
                {
                    address: addr,
                    addressType: p.addressType || 'unknown',
                    rssi: typeof p.rssi === 'number' ? p.rssi : 0,
                    connectable: typeof p.connectable === 'boolean' ? p.connectable : undefined,
                    localName: a.localName || undefined,
                    txPowerLevel: typeof a.txPowerLevel === 'number' ? a.txPowerLevel : undefined,
                    serviceUuids: Array.isArray(a.serviceUuids) && a.serviceUuids.length ? a.serviceUuids : undefined,
                    manufacturerData: Buffer.isBuffer(a.manufacturerData) ? a.manufacturerData : undefined,
                    serviceData: serviceData && serviceData.length ? serviceData : undefined,
                },
                p,
            );
        };
        this.noble.on('discover', this.onDiscover);
        this.watchEnableStatus();
        this.enableStatus = 0;
        try {
            await this.noble.startScanningAsync([], true);
        } catch (e) {
            this.detachDiscover();
            throw e;
        }
        this.scanning = true;
        this.scanStartedAt = Date.now();
        this.log.debug(this.pausedLogged ? 'BLE scan resumed' : 'BLE scan started');
        this.pausedLogged = false;
    }

    private detachDiscover(): void {
        if (this.onDiscover) {
            try {
                if (typeof this.noble.removeListener === 'function') {
                    this.noble.removeListener('discover', this.onDiscover);
                }
            } catch {
                // ignore — noble may be in a degraded state
            }
            this.onDiscover = null;
        }
    }

    private async doStop(): Promise<void> {
        this.detachDiscover();
        // Clear the flag before stopping, so our own scanStop event is not
        // mistaken for an external one.
        this.scanning = false;
        try {
            await this.noble.stopScanningAsync();
            this.pausedLogged = this.wanted && this.suspendCount > 0;
            this.log.debug(this.pausedLogged ? 'BLE scan paused' : 'BLE scan stopped');
        } catch {
            // ignore
        }
    }
}

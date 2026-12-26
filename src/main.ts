import { Adapter, EXIT_CODES, type AdapterOptions } from '@iobroker/adapter-core';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type {
    BleFilter,
    BleGatewayAdapterConfig,
    BlePacket,
    BleReceiver,
    ControllerInfo,
    GattCharPayload,
    GattConnectPayload,
    GattDescriptorPayload,
    GattDescriptorWritePayload,
    GattDisconnectPayload,
    GattSubscribePayload,
    GattWriteAndSubscribePayload,
    GattWritePayload,
    SubscribePayload,
    Subscription,
    UnsubscribePayload,
} from './types';
import { BleScanner, type Advertisement } from './lib/scanner';
import { readHciInfos } from './lib/hci-info';
import type { AdapterTimers } from './lib/timers';
import { GattProxy, targetedGattDiscovery } from './lib/gatt-proxy';
import { applyNobleHciPatch } from './lib/noble-hci-patch';
import { SubscriptionTable } from './lib/subscription-table';
import { normalizeUuid } from './lib/uuid';
import { bluetoothControllerUsers, claimBluetoothController, usedBySuffix } from './lib/used-resources';
import {
    instanceOf,
    LOCAL_RADIO,
    RADIO_HEARD_MS,
    chooseRadio,
    type HeardEntry,
    parseRadioAdvertisements,
    RADIO_ADVERTISEMENTS,
    RADIO_DISCONNECTED,
    RADIO_HEARTBEAT_MS,
    RADIO_MESSAGE_TYPE,
    RADIO_NOTIFY,
    RADIO_RESULT,
    RadioRegistry,
    type RemoteRadio,
} from './lib/radios';
import { noWriteAndSubscribe, RadioGatt } from './lib/radio-gatt';
import { packetsOf } from './lib/ad-parser';
import { DuplicateFilter } from './lib/duplicate-filter';
import {
    GATEWAY_ADVERTISEMENTS,
    type GatewayInfo,
    isSupplierId,
    SUPPLIER_CHECK_MS,
    supplierObjectId,
    SupplierRegistry,
} from './lib/suppliers';

interface HciAdapterInfo {
    value: number | string;
    label: string;
}

interface HciAdapterEntry {
    id: number;
    address: string;
}

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;
const ALIVE_PREFIX = 'system.adapter.';
const ALIVE_SUFFIX = '.alive';
// A peripheral seen this recently can be connected without scanning for it first.
const PERIPHERAL_FRESH_MS = 30000;
// A running scan without a single advertisement for this long is restarted.
const SCAN_SILENCE_MS = 60000;
// A controller that stays lost this long makes the adapter restart itself.
const POWER_LOSS_RESTART_MS = 15000;
// js-controller's handlers of UI client subscriptions (not re-exported by adapter-core).
type RadioSubscribeHandler = NonNullable<AdapterOptions['uiClientSubscribe']>;
type UserInterfaceSubscribeInfo = Parameters<RadioSubscribeHandler>[0];
type UserInterfaceClientSubscribeReturnType = Awaited<ReturnType<RadioSubscribeHandler>>;
type UserInterfaceUnsubscribeInfo = Parameters<NonNullable<AdapterOptions['uiClientUnsubscribe']>>[0];

// The value of `hciDevice` for "no controller of its own, only remote radios".
const NO_CONTROLLER = 'none';

// "ble-gateway.0.radios.<id>.allowGatt" → "<id>"
function radioIdOf(stateId: string): string {
    const parts = stateId.split('.');
    return parts[parts.length - 2] || '';
}

// Commands a client may have to know about beforehand (`getStatus`): an older
// gateway does not answer a command it does not know.
const FEATURES = ['gattWriteAndSubscribe', 'gattTargetedDiscovery'];

const GATT_COMMANDS = new Set([
    'gattConnect',
    'gattSubscribe',
    'gattUnsubscribe',
    'gattWrite',
    'gattWriteAndSubscribe',
    'gattRead',
    'gattDescriptors',
    'gattReadDescriptor',
    'gattWriteDescriptor',
    'gattDisconnect',
]);

function readSysFile(path: string): string {
    try {
        return readFileSync(path, 'utf8').trim();
    } catch {
        return '';
    }
}

async function readHciAdapters(timers: AdapterTimers): Promise<HciAdapterEntry[]> {
    // Primary: HCI ioctl (works regardless of sysfs attribute availability).
    try {
        const infos = await readHciInfos(timers);
        if (infos.length) {
            return infos.map(i => ({ id: i.devId, address: i.address.toUpperCase() })).sort((a, b) => a.id - b.id);
        }
    } catch {
        // fall through
    }
    // Fallback: sysfs. Older kernels and non-Linux platforms.
    const out: HciAdapterEntry[] = [];
    const sysPath = '/sys/class/bluetooth';
    try {
        if (existsSync(sysPath)) {
            for (const name of readdirSync(sysPath)) {
                const m = /^hci(\d+)$/.exec(name);
                if (!m) {
                    continue;
                }
                out.push({
                    id: parseInt(m[1], 10),
                    address: readSysFile(`${sysPath}/${name}/address`).toUpperCase(),
                });
            }
        }
    } catch {
        // ignore
    }
    out.sort((a, b) => a.id - b.id);
    return out;
}

// Resolve a configured value (MAC string or numeric index) to the current hciX id.
// Returns -1 if a MAC was given but no controller currently exposes it.
async function resolveHciId(timers: AdapterTimers, value: number | string | undefined): Promise<number> {
    if (typeof value === 'string' && MAC_RE.test(value.trim())) {
        const wanted = value.trim().toUpperCase();
        // The HCI probe can come back empty on a transient failure (no
        // Command Complete within the timeout); the sysfs fallback then has no
        // MACs on recent kernels. Probe once more before giving up.
        for (let attempt = 0; attempt < 2; attempt++) {
            const adapters = await readHciAdapters(timers);
            const match = adapters.find(a => a.address === wanted);
            if (match) {
                return match.id;
            }
            if (attempt === 0) {
                await timers.delay(300);
            }
        }
        return -1;
    }
    const n = parseInt(value as string, 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function listHciAdapters(timers: AdapterTimers): Promise<HciAdapterInfo[]> {
    // Primary: query each controller via raw HCI commands (Read_BD_ADDR /
    // Read_Local_Name). Recent Pi kernels no longer expose those attributes in
    // sysfs, so this is the only reliable source for both name and MAC.
    const out: HciAdapterInfo[] = [];
    try {
        const infos = await readHciInfos(timers);
        for (const info of infos) {
            const parts: string[] = [];
            if (info.name) {
                parts.push(info.name);
            }
            if (info.address) {
                parts.push(info.address);
            }
            const hciName = `hci${info.devId}`;
            const label = parts.length ? `${hciName} — ${parts.join(' · ')}` : hciName;
            out.push({ value: info.address || info.devId, label });
        }
    } catch {
        // fall through to sysfs probe
    }
    if (out.length) {
        return out;
    }

    // Fallback: sysfs (older kernels, non-Linux dev environments).
    const sysPath = '/sys/class/bluetooth';
    try {
        if (existsSync(sysPath)) {
            for (const name of readdirSync(sysPath)) {
                const m = /^hci(\d+)$/.exec(name);
                if (!m) {
                    continue;
                }
                const id = parseInt(m[1], 10);
                const base = `${sysPath}/${name}`;
                const address = readSysFile(`${base}/address`).toUpperCase();
                const product = readSysFile(`${base}/device/product`);
                const manufacturer = readSysFile(`${base}/device/manufacturer`);
                const friendly = product || manufacturer;
                const parts: string[] = [];
                if (friendly) {
                    parts.push(friendly);
                }
                if (address) {
                    parts.push(address);
                }
                const label = parts.length ? `${name} — ${parts.join(' · ')}` : name;
                out.push({ value: address || id, label });
            }
        }
    } catch {
        // ignore
    }
    return out;
}

function parsePrefixes(raw: string | undefined): string[] {
    if (!raw) {
        return [];
    }
    return raw
        .split(',')
        .map(p => p.trim().toLowerCase())
        .filter(p => p.length > 0);
}

function matchesPrefix(name: string, prefixes: string[]): boolean {
    if (!prefixes.length) {
        return true;
    }
    if (!name) {
        return false;
    }
    const lower = name.toLowerCase();
    return prefixes.some(p => lower.startsWith(p));
}

// What `minIntervalMs` applies to: a device can send blocks of several manufacturers in turn
// (a Govee H5075 its measurement and an iBeacon), and one must not hold back the other.
function throttleKey(adv: Advertisement): string {
    return `${adv.address}/${adv.manufacturerData?.toString('hex', 0, 2) || ''}`;
}

function isEmptyFilter(f: BleFilter): boolean {
    return (
        !(f.macs && f.macs.length) &&
        !(f.serviceUuids && f.serviceUuids.length) &&
        !(f.namePrefixes && f.namePrefixes.length) &&
        f.manufacturerId === undefined
    );
}

class BleGatewayAdapter extends Adapter {
    declare public config: BleGatewayAdapterConfig;

    private noble: any = null;
    private scanner: BleScanner | null = null;
    private currentHci = -1;
    // Pending wait for noble's `poweredOn`, shared by concurrent ensureNoble() callers.
    private poweringOn: Promise<void> | null = null;
    private stopping = false;
    // Recovery of a lost controller (see handlePowerState).
    private wasPoweredOn = false;
    private powerLossTimer: ioBroker.Timeout | undefined;
    private sawAdvertisement = false;
    private scanRestartedAt = 0;

    // key = `${subscriberId}::${subscriptionId}`
    private subscriptions: Map<string, Subscription> = new Map();
    private readonly subscriptionTable = new SubscriptionTable(this.subscriptions);
    // subscriberIds whose `.alive` foreign state we currently watch
    private watchedAlive: Set<string> = new Set();
    // Active diagnostic-scan collector (admin "scan" button); null when idle.
    private diag: Map<string, { address: string; localName: string; rssi: number; radio: string }> | null = null;
    // Apps that scan for us (see lib/radios.ts).
    private readonly radios = new RadioRegistry();
    // GATT connections through those apps (see lib/radio-gatt.ts).
    private readonly radioGatt: RadioGatt;
    // Which radio heard which device last, and how well: per lowercased MAC, per radio.
    private readonly heard = new Map<string, Map<string, HeardEntry>>();
    // gattConnect calls waiting for a radio to hear a device (no controller of its own).
    private readonly radioWaiters = new Map<string, Set<(radio: string) => void>>();
    // Radios the user allowed to connect devices (`radios.<id>.allowGatt`).
    private readonly gattAllowed = new Set<string>();
    private heardTimer: ioBroker.Interval | undefined;
    // Receivers of other adapters, e.g. ESPHome Bluetooth proxies (see lib/suppliers.ts).
    private readonly suppliers = new SupplierRegistry();
    private readonly duplicates = new DuplicateFilter();
    private supplierTimer: ioBroker.Interval | undefined;
    // The state writes of the suppliers, one after another.
    private supplierWrites: Promise<void> = Promise.resolve();

    // GATT connections on behalf of other instances.
    private readonly gatt: GattProxy;
    // Last noble peripheral object and time seen, per lowercased MAC (for gattConnect).
    private readonly peripherals = new Map<string, { peripheral: any; lastSeen: number }>();
    // gattConnect calls waiting for a device to advertise, per lowercased MAC.
    private readonly discoveries = new Map<string, Set<(peripheral: any) => void>>();
    private pruneTimer: ioBroker.Interval | undefined;
    private scanSilenceWarned = false;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'ble-gateway',
            unload: cb => this.onUnload(cb),
            message: obj => this.onAdapterMessage(obj),
            stateChange: (id, state) => this.onStateChange(id, state),
            ready: () => this.onReady(),
            // Remote radios: js-controller handles `clientSubscribe` and its renewals itself.
            uiClientSubscribe: info => this.onRadioSubscribe(info),
            uiClientUnsubscribe: info => this.onRadioUnsubscribe(info),
        });
        this.gatt = new GattProxy({
            // this.log is only set once the adapter has connected — resolve it per call.
            log: {
                info: m => this.log.info(m),
                warn: m => this.log.warn(m),
                error: m => this.log.error(m),
                debug: m => this.log.debug(m),
            },
            timers: this,
            findPeripheral: (address, timeoutMs) => this.findPeripheral(address, timeoutMs),
            suspendScan: () => this.scanner?.suspend() ?? Promise.resolve(),
            resumeScan: async () => {
                try {
                    await this.scanner?.resume();
                } finally {
                    // Also if the scan did not come back: the pause no longer counts as active.
                    await this.updateConnectionStatus().catch(() => undefined);
                }
            },
            send: (instance, command, message) => this.sendTo(instance, command, message),
            onChange: () => this.connectionsChanged(),
        });
        this.radioGatt = new RadioGatt({
            log: {
                info: m => this.log.info(m),
                warn: m => this.log.warn(m),
                error: m => this.log.error(m),
                debug: m => this.log.debug(m),
            },
            timers: this,
            radio: id => this.radios.get(id),
            push: (radio, data) => this.pushToRadio(radio, data),
            send: (instance, command, message) => this.sendTo(instance, command, message),
            onChange: () => this.connectionsChanged(),
        });
    }

    private connectionsChanged(): void {
        if (!this.stopping) {
            void this.setStateAsync('info.connections', this.gatt.size + this.radioGatt.size, true).catch(
                () => undefined,
            );
            void this.updateConnectionStatus().catch(() => undefined);
        }
    }

    // Scanning and GATT are independent uses of the same controller. A GATT
    // client may unsubscribe from advertisements while its connection stays open.
    private async updateConnectionStatus(): Promise<void> {
        if (this.stopping) {
            return;
        }
        const localActive = Boolean(
            this.scanner?.isPoweredOn() &&
            (this.scanner.isScanning() || this.gatt.size > 0 || (this.needsScan() && this.gatt.isHoldingScan())),
        );
        const connected = this.noController() ? this.hasRemoteSource() : localActive || this.radioGatt.size > 0;
        await this.setStateAsync('info.connection', connected, true);
    }

    private async onReady(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);
        await this.setStateAsync('info.subscribers', 0, true);
        await this.setStateAsync('info.subscriptions', '[]', true);
        await this.setStateAsync('info.connections', 0, true);
        await this.setStateAsync('info.radios', 0, true);
        // Radios register again after a restart; until then none of them is connected.
        const radioStates = await this.getStatesAsync('radios.*.connected').catch(() => ({}));
        for (const id of Object.keys(radioStates || {})) {
            await this.setForeignStateAsync(id, false, true).catch(() => undefined);
        }
        // The same for the receivers of other adapters, unless one has delivered something meanwhile.
        const isOnline = (stateId: string): boolean =>
            this.suppliers
                .info()
                .some(g => g.connected && stateId === `${this.namespace}.gateways.${supplierObjectId(g.id)}.connected`);
        const gatewayStates = await this.getStatesAsync('gateways.*.connected').catch(() => ({}));
        for (const id of Object.keys(gatewayStates || {})) {
            if (!isOnline(id)) {
                await this.setForeignStateAsync(id, false, true).catch(() => undefined);
            }
        }
        // Which radios may connect devices: the user's decision, kept in `radios.<id>.allowGatt`.
        const allowed: Record<string, ioBroker.State | null | undefined> = await this.getStatesAsync(
            'radios.*.allowGatt',
        ).catch(() => ({}));
        for (const [id, state] of Object.entries(allowed || {})) {
            if (state?.val === true) {
                this.gattAllowed.add(radioIdOf(id));
            }
        }
        await this.subscribeStatesAsync('radios.*.allowGatt');
        this.heardTimer = this.setInterval(() => this.pruneHeard(), RADIO_HEARD_MS);
        this.supplierTimer = this.setInterval(() => {
            void this.suppliersGone(this.suppliers.expire(), 'no message for 60 s');
        }, SUPPLIER_CHECK_MS);

        if (this.noController()) {
            this.log.info('ble-gateway ready — no Bluetooth controller of its own, only remote radios.');
            return;
        }
        if (process.platform !== 'linux' && process.platform !== 'darwin') {
            this.log.warn(
                `BLE scanning requires Linux (BlueZ) or macOS. Current platform: ${process.platform}. ` +
                    `The gateway stays up but cannot open a controller here.`,
            );
        }
        // Intentionally do NOT open the controller here. noble is initialised
        // lazily on the first subscribe, so with no subscribers no port is opened.
        this.log.info('ble-gateway ready — waiting for subscribers (no BLE port opened until first subscribe).');
    }

    // The source "none": no controller of its own, only remote radios.
    private noController(): boolean {
        return (
            String(this.config.hciDevice ?? '')
                .trim()
                .toLowerCase() === NO_CONTROLLER
        );
    }

    private onUnload(cb: () => void): void {
        this.stopping = true;
        if (this.pruneTimer) {
            this.clearInterval(this.pruneTimer);
            this.pruneTimer = undefined;
        }
        if (this.powerLossTimer) {
            this.clearTimeout(this.powerLossTimer);
            this.powerLossTimer = undefined;
        }
        if (this.heardTimer) {
            this.clearInterval(this.heardTimer);
            this.heardTimer = undefined;
        }
        if (this.supplierTimer) {
            this.clearInterval(this.supplierTimer);
            this.supplierTimer = undefined;
        }
        this.radioGatt.clear();
        // Tell the apps at once rather than letting them find out from `alive`.
        for (const radio of this.radios.clear()) {
            this.pushToRadio(radio, { op: 'bye', reason: 'stopping' });
        }
        const finish = (): void => {
            try {
                cb();
            } catch {
                // ignore
            }
        };
        // Stop the scan first, so the GATT pause ending in disconnectAll() does not restart it.
        void Promise.resolve(this.scanner?.stop())
            .catch(() => undefined)
            .then(() => this.gatt.disconnectAll())
            .catch(() => undefined)
            .finally(finish);
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (id.startsWith(`${this.namespace}.radios.`) && id.endsWith('.allowGatt')) {
            void this.onAllowGatt(id, state);
            return;
        }
        if (!id.startsWith(ALIVE_PREFIX) || !id.endsWith(ALIVE_SUFFIX)) {
            return;
        }
        const clientId = id.slice(ALIVE_PREFIX.length, id.length - ALIVE_SUFFIX.length);
        // alive removed (null) or turned false → the client is gone.
        if (!state || state.val === false) {
            void this.dropClient(clientId);
        }
    }

    // The user allowed a radio to connect devices, or took that back.
    private async onAllowGatt(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        const radioId = radioIdOf(id);
        const allowed = state?.val === true;
        if (allowed !== this.gattAllowed.has(radioId)) {
            const radio = this.radios.get(radioId);
            if (radio?.gatt) {
                this.pushToRadio(radio, { op: 'gatt', allowed });
            }
        }
        if (allowed) {
            this.gattAllowed.add(radioId);
        } else {
            this.gattAllowed.delete(radioId);
            const closed = this.radioGatt.dropRadio(radioId, 'the radio may no longer connect devices', true);
            if (closed) {
                this.log.info(`Radio ${radioId} may no longer connect devices — closed its ${closed} connection(s)`);
            }
        }
        if (state && !state.ack) {
            await this.setStateAsync(id.slice(this.namespace.length + 1), allowed, true).catch(() => undefined);
        }
    }

    // Forget everything an instance had: subscriptions and GATT connections.
    private async dropClient(clientId: string): Promise<void> {
        if (this.hasSubscriber(clientId)) {
            this.log.info(`Subscriber ${clientId} is no longer alive — dropping its subscriptions`);
            await this.removeSubscriptionsFor(clientId);
        }
        const closed = (await this.gatt.dropOwner(clientId)) + (await this.radioGatt.dropOwner(clientId));
        if (closed) {
            this.log.info(`${clientId} is no longer alive — closed its ${closed} GATT connection(s)`);
        }
        await this.suppliersGone(this.suppliers.senderGone(clientId), `${clientId} stopped`);
        await this.maybeUnwatch(clientId);
    }

    // ---- noble / scanner lifecycle ---------------------------------------

    // Create noble for `hciId` (once per process) and wait until the controller
    // is powered on. Safe to call concurrently: every caller resolves only after
    // `poweredOn`, not merely after the noble instance exists.
    private async ensureNoble(hciId: number): Promise<void> {
        if (this.noble && this.currentHci !== hciId) {
            // The @stoprocent/noble HCI binding holds native socket state that
            // cannot be cleanly reset in-process. Switching controllers requires
            // a process restart.
            throw new Error(
                `Cannot switch to hci${hciId} in-process — please restart the adapter to apply the change.`,
            );
        }

        if (!this.noble) {
            const nobleModule = require('@stoprocent/noble');
            this.patchNoble();
            // By default noble reports an advertisement together with its scan response, and the
            // manufacturer data of the scan response replaces the one of the advertisement (Govee
            // H5075: the iBeacon replaces the measurement). With this it reports both, one after the
            // other. noble reads it at every report; a value the user has set stays.
            process.env.NOBLE_REPORT_ALL_HCI_EVENTS ??= '1';
            // `deviceId` reaches noble's HCI layer directly; the NOBLE_HCI_DEVICE_ID
            // environment variable is only its fallback (and would not suit compact mode).
            this.noble = nobleModule.withBindings('hci', { deviceId: hciId });
            this.currentHci = hciId;
            void claimBluetoothController(this, hciId);
            this.noble.on?.('stateChange', (state: string) => this.handlePowerState(state));
            this.scanner = new BleScanner(
                this.noble,
                {
                    info: m => this.log.info(m),
                    warn: m => this.log.warn(m),
                    error: m => this.log.error(m),
                    debug: m => this.log.debug(m),
                },
                this,
                // The scan also stops and starts without a request, e.g. when a lost controller is back.
                () => void this.updateConnectionStatus().catch(() => undefined),
            );
            // Forget peripherals not seen for a while (random addresses rotate,
            // so the cache would otherwise grow forever).
            this.pruneTimer = this.setInterval(() => {
                const limit = Date.now() - 2 * PERIPHERAL_FRESH_MS;
                for (const [address, entry] of this.peripherals) {
                    if (entry.lastSeen < limit) {
                        this.peripherals.delete(address);
                    }
                }
                this.checkScanAlive();
            }, PERIPHERAL_FRESH_MS);
        }

        const scanner = this.scanner!;
        if (scanner.isPoweredOn()) {
            return;
        }
        // Not (or no longer) powered on: wait. A failed wait is not cached, so
        // the next caller waits again instead of passing an unpowered controller.
        if (!this.poweringOn) {
            this.poweringOn = scanner
                .waitPoweredOn(15000)
                .then(() => this.log.info(`Bluetooth controller hci${hciId} powered on`))
                .finally(() => {
                    this.poweringOn = null;
                });
        }
        await this.poweringOn;
    }

    // Start scanning if not already running. Caller must have called ensureNoble.
    // No isScanning() shortcut here: a stop may still be queued in the scanner,
    // and start() is a no-op anyway when the scan is already running.
    private async ensureScanning(): Promise<void> {
        if (!this.scanner) {
            throw new Error('BLE not initialised');
        }
        await this.scanner.start((adv, peripheral) => this.handleAdvertisement(adv, peripheral));
        await this.updateConnectionStatus().catch(() => undefined);
    }

    // Anything that needs advertisements right now: subscribers, the
    // diagnostic scan, or a gattConnect waiting for its device to show up.
    private needsScan(): boolean {
        return this.subscriptions.size > 0 || !!this.diag || this.discoveries.size > 0;
    }

    // Stop scanning when nothing needs the controller any more. Not gated on
    // isScanning(): a start may still be pending, and stop() is queued behind it.
    private async maybeStopScanning(): Promise<void> {
        if (!this.needsScan() && this.scanner) {
            await this.scanner.stop();
            await this.updateConnectionStatus();
        }
    }

    // Resolve the configured (or given) controller to its current hciX id.
    private async resolveController(value: number | string | undefined = this.config.hciDevice): Promise<number> {
        if (
            String(value ?? '')
                .trim()
                .toLowerCase() === NO_CONTROLLER
        ) {
            throw new Error('This gateway has no Bluetooth controller of its own (source "none", only remote radios)');
        }
        // Once noble runs on the configured controller, do not probe the HCI
        // devices again: the probe opens raw sockets next to noble's and takes
        // ~2 s — too much for every gattConnect and subscribe.
        if (this.noble && this.currentHci >= 0 && String(value) === String(this.config.hciDevice)) {
            return this.currentHci;
        }
        const hci = await resolveHciId(this, value);
        if (hci < 0) {
            const adapters = await readHciAdapters(this);
            throw new Error(
                `Configured controller ${String(value)} not present. ` +
                    `Available: ${adapters.map(a => `hci${a.id}=${a.address || '?'}`).join(', ') || 'none'}`,
            );
        }
        return hci;
    }

    // Resolve the controller and make sure noble runs (powered on) on it.
    private async openController(value?: number | string): Promise<number> {
        const hci = await this.resolveController(value);
        await this.ensureNoble(hci);
        return hci;
    }

    // The noble peripheral for a MAC: from the cache if seen recently, otherwise
    // scan until the device advertises (or the timeout hits).
    private findPeripheral(address: string, timeoutMs: number): Promise<any> {
        const cached = this.peripherals.get(address);
        if (cached && Date.now() - cached.lastSeen < PERIPHERAL_FRESH_MS) {
            return Promise.resolve(cached.peripheral);
        }
        return new Promise((resolve, reject) => {
            let waiters = this.discoveries.get(address);
            if (!waiters) {
                waiters = new Set();
                this.discoveries.set(address, waiters);
            }
            const own: { timer?: ioBroker.Timeout; waiter?: (peripheral: any) => void } = {};
            const done = (): void => {
                this.clearTimeout(own.timer);
                if (own.waiter) {
                    waiters.delete(own.waiter);
                }
                if (!waiters.size && this.discoveries.get(address) === waiters) {
                    this.discoveries.delete(address);
                }
                // Drop the scan again if only this discovery wanted it.
                void this.maybeStopScanning().catch(() => undefined);
            };
            own.waiter = (peripheral: any): void => {
                done();
                resolve(peripheral);
            };
            own.timer = this.setTimeout(() => {
                done();
                reject(new Error(`${address} not seen within ${timeoutMs} ms`));
            }, timeoutMs);
            waiters.add(own.waiter);
            this.ensureScanning().catch(e => {
                done();
                reject(e instanceof Error ? e : new Error(String(e)));
            });
        });
    }

    // ---- subscriptions ----------------------------------------------------

    private hasSubscriber(subscriberId: string): boolean {
        for (const sub of this.subscriptions.values()) {
            if (sub.subscriberId === subscriberId) {
                return true;
            }
        }
        return false;
    }

    private async watchAlive(subscriberId: string): Promise<void> {
        if (this.watchedAlive.has(subscriberId)) {
            return;
        }
        this.watchedAlive.add(subscriberId);
        try {
            await this.subscribeForeignStatesAsync(`${ALIVE_PREFIX}${subscriberId}${ALIVE_SUFFIX}`);
        } catch (e) {
            this.log.debug(`watchAlive ${subscriberId}: ${(e as Error).message}`);
        }
    }

    // Stop watching an instance once it has neither subscriptions nor GATT connections nor delivers advertisements.
    private async maybeUnwatch(clientId: string): Promise<void> {
        if (
            !this.hasSubscriber(clientId) &&
            !this.gatt.hasOwner(clientId) &&
            !this.radioGatt.hasOwner(clientId) &&
            !this.suppliers.hasConnected(clientId)
        ) {
            await this.unwatchAlive(clientId);
        }
    }

    private async unwatchAlive(subscriberId: string): Promise<void> {
        if (!this.watchedAlive.has(subscriberId)) {
            return;
        }
        this.watchedAlive.delete(subscriberId);
        try {
            await this.unsubscribeForeignStatesAsync(`${ALIVE_PREFIX}${subscriberId}${ALIVE_SUFFIX}`);
        } catch {
            // ignore
        }
    }

    private async removeSubscriptionsFor(subscriberId: string): Promise<void> {
        let removed = 0;
        for (const [key, sub] of this.subscriptions) {
            if (sub.subscriberId === subscriberId) {
                this.subscriptions.delete(key);
                removed++;
            }
        }
        if (removed) {
            await this.maybeUnwatch(subscriberId);
            await this.updateInfoStates();
            await this.maybeStopScanning();
        }
    }

    private async updateInfoStates(): Promise<void> {
        const subscribers = new Set<string>();
        const list: { subscriber: string; subscriptionId: string; filter: BleFilter }[] = [];
        for (const sub of this.subscriptions.values()) {
            subscribers.add(sub.subscriberId);
            list.push({ subscriber: sub.subscriberId, subscriptionId: sub.subscriptionId, filter: sub.filter });
        }
        await this.setStateAsync('info.subscribers', subscribers.size, true);
        await this.setStateAsync('info.subscriptions', JSON.stringify(list), true);
    }

    private controllerInfo(): ControllerInfo {
        return {
            hciId: this.currentHci,
            powerState: this.scanner?.getPowerState() ?? 'unknown',
            scanning: this.scanner?.isScanning() ?? false,
        };
    }

    // ---- advertisement matching & delivery --------------------------------

    // A controller can drop off while in use: USB dongles re-enumerate after a
    // firmware hang, often under a new hciX. noble cannot re-open a controller
    // in-process, so if it stays lost the adapter restarts itself — and on
    // start resolves the configured MAC to its current hciX again.
    private handlePowerState(state: string): void {
        if (state === 'poweredOn') {
            this.wasPoweredOn = true;
            if (this.powerLossTimer) {
                this.clearTimeout(this.powerLossTimer);
                this.powerLossTimer = undefined;
                this.log.info(`Bluetooth controller hci${this.currentHci} is back`);
            }
            void this.updateConnectionStatus().catch(() => undefined);
            return;
        }
        if (!this.wasPoweredOn || this.powerLossTimer || this.stopping) {
            return;
        }
        this.log.warn(
            `Bluetooth controller hci${this.currentHci} is ${state} — restarting the adapter ` +
                `if it is not back within ${POWER_LOSS_RESTART_MS / 1000} s`,
        );
        void this.updateConnectionStatus().catch(() => undefined);
        this.powerLossTimer = this.setTimeout(() => {
            this.powerLossTimer = undefined;
            void this.restartForController(`controller hci${this.currentHci} is ${state}`);
        }, POWER_LOSS_RESTART_MS);
    }

    private async restartForController(reason: string): Promise<void> {
        if (this.stopping) {
            return;
        }
        let moved = '';
        try {
            const hci = await resolveHciId(this, this.config.hciDevice);
            if (hci >= 0 && hci !== this.currentHci) {
                moved = ` (${String(this.config.hciDevice)} is now hci${hci})`;
            }
        } catch {
            // only for the message
        }
        if (this.stopping) {
            return;
        }
        this.log.error(`Bluetooth ${reason}${moved} — restarting the adapter to open it again`);
        if (typeof this.terminate === 'function') {
            this.terminate(`Bluetooth ${reason}`, EXIT_CODES.START_IMMEDIATELY_AFTER_STOP);
        }
    }

    // Watchdog: the controller can refuse "scan enable" while noble believes it
    // scans — then nothing arrives at all, for every subscriber. Restart the
    // scan; if that does not help either (and devices were seen before, so the
    // air is not simply empty), restart the adapter.
    private checkScanAlive(): void {
        const silent = this.scanner?.silentMs() ?? 0;
        if (silent < SCAN_SILENCE_MS || this.stopping) {
            return;
        }
        if (this.scanRestartedAt && this.sawAdvertisement) {
            void this.restartForController(`scan delivers no advertisements for ${Math.round(silent / 1000)} s`);
            return;
        }
        this.scanRestartedAt = Date.now();
        const msg = `No BLE advertisement for ${Math.round(silent / 1000)} s — restarting the scan`;
        if (this.scanSilenceWarned) {
            this.log.debug(msg);
        } else {
            this.log.warn(msg);
            this.scanSilenceWarned = true;
        }
        void this.scanner?.restart().catch(e => this.log.debug(`Scan restart failed: ${(e as Error).message}`));
    }

    private handleAdvertisement(adv: Advertisement, peripheral: any): void {
        this.scanSilenceWarned = false;
        this.sawAdvertisement = true;
        this.scanRestartedAt = 0;
        if (peripheral) {
            this.peripherals.set(adv.address, { peripheral, lastSeen: Date.now() });
            const waiters = this.discoveries.get(adv.address);
            if (waiters) {
                for (const waiter of [...waiters]) {
                    waiter(peripheral);
                }
            }
        }
        this.dispatch(adv, LOCAL_RADIO);
    }

    // An advertisement of any radio, the own controller's, a remote one's or a
    // supplier's: to the diagnostic scan and to every matching subscription.
    private dispatch(adv: Advertisement, radio: string): void {
        let heard = this.heard.get(adv.address);
        if (!heard) {
            heard = new Map();
            this.heard.set(adv.address, heard);
        }
        heard.set(radio, { rssi: adv.rssi, ts: Date.now() });
        const waiting = this.radioWaiters.get(adv.address);
        if (waiting) {
            for (const w of [...waiting]) {
                w(radio);
            }
        }
        if (this.diag) {
            const prev = this.diag.get(adv.address);
            if (!prev || (adv.localName && !prev.localName)) {
                this.diag.set(adv.address, {
                    address: adv.address,
                    localName: adv.localName || '',
                    rssi: adv.rssi,
                    radio,
                });
            }
        }
        if (!this.subscriptions.size) {
            return;
        }
        const now = Date.now();
        // The same packet heard by several receivers goes out once, whoever they are
        const packets = packetsOf(adv).filter(p => !this.duplicates.isDuplicate(p, radio, now));
        if (!packets.length) {
            this.suppliers.countDuplicate(radio);
            return;
        }
        const receivers = this.receiversOf(heard, now);
        for (const sub of this.subscriptions.values()) {
            // All packets of one advertisement are checked before the first counts for minIntervalMs
            const due = packets.filter(
                p =>
                    this.matchFilter(sub.filter, p) &&
                    (!sub.minIntervalMs || now - (sub.lastSent.get(throttleKey(p)) || 0) >= sub.minIntervalMs),
            );
            for (const packet of due) {
                if (sub.minIntervalMs) {
                    sub.lastSent.set(throttleKey(packet), now);
                }
                this.deliver(sub, packet, now, radio, receivers);
            }
        }
    }

    // Who heard the device lately, strongest first: a packet stands for the copies that were dropped.
    private receiversOf(heard: Map<string, HeardEntry>, now: number): BleReceiver[] {
        return [...heard]
            .filter(([, { ts }]) => now - ts <= RADIO_HEARD_MS)
            .map(([radio, { rssi, ts }]) => ({ radio, rssi, ts }))
            .sort((a, b) => b.rssi - a.rssi);
    }

    private matchFilter(f: BleFilter, adv: Advertisement): boolean {
        if (f.macs && f.macs.length) {
            if (!f.macs.includes(adv.address)) {
                return false;
            }
        }
        if (f.serviceUuids && f.serviceUuids.length) {
            // Like noble's own scan filter: advertised service UUIDs and the
            // UUIDs of service data both count (BTHome, Xiaomi, ... only send
            // service data).
            const advU = [...(adv.serviceUuids || []), ...(adv.serviceData || []).map(sd => sd.uuid)].map(
                normalizeUuid,
            );
            const want = f.serviceUuids.map(normalizeUuid);
            if (!want.some(w => advU.includes(w))) {
                return false;
            }
        }
        if (f.namePrefixes && f.namePrefixes.length) {
            if (!matchesPrefix(adv.localName || '', f.namePrefixes)) {
                return false;
            }
        }
        if (f.manufacturerId !== undefined) {
            const md = adv.manufacturerData;
            if (!md || md.length < 2 || md.readUInt16LE(0) !== f.manufacturerId) {
                return false;
            }
        }
        return true;
    }

    private deliver(sub: Subscription, adv: Advertisement, ts: number, radio: string, receivers: BleReceiver[]): void {
        const packet: BlePacket = {
            subscriptionId: sub.subscriptionId,
            address: adv.address,
            addressType: adv.addressType,
            rssi: adv.rssi,
            ts,
            radio,
            receivers,
        };
        if (adv.connectable !== undefined) {
            packet.connectable = adv.connectable;
        }
        if (adv.localName) {
            packet.localName = adv.localName;
        }
        if (adv.txPowerLevel !== undefined) {
            packet.txPowerLevel = adv.txPowerLevel;
        }
        if (adv.serviceUuids) {
            packet.serviceUuids = adv.serviceUuids;
        }
        if (adv.manufacturerData) {
            packet.manufacturerData = adv.manufacturerData.toString('hex');
        }
        if (adv.serviceData) {
            packet.serviceData = adv.serviceData.map(sd => ({ uuid: sd.uuid, data: sd.data.toString('hex') }));
        }
        // Fire-and-forget push; no callback. The subscriber handles 'blePacket'.
        this.sendTo(sub.subscriberId, 'blePacket', packet);
    }

    // ---- message router ---------------------------------------------------

    private async onAdapterMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj?.command) {
            return;
        }
        if (GATT_COMMANDS.has(obj.command)) {
            await this.handleGatt(obj);
            return;
        }
        switch (obj.command) {
            case 'subscribe':
                await this.handleSubscribe(obj);
                break;
            case 'unsubscribe':
                await this.handleUnsubscribe(obj);
                break;
            case RADIO_ADVERTISEMENTS:
                this.handleRadioAdvertisements(obj);
                break;
            case GATEWAY_ADVERTISEMENTS:
                await this.handleGatewayAdvertisements(obj);
                break;
            case RADIO_RESULT:
            case RADIO_NOTIFY:
            case RADIO_DISCONNECTED:
                this.handleRadioGattMessage(obj);
                break;
            case 'getStatus':
                if (obj.callback) {
                    this.sendTo(
                        obj.from,
                        obj.command,
                        {
                            features: FEATURES,
                            controller: this.noController() ? null : this.controllerInfo(),
                            radios: this.radios.info().map(r => ({
                                ...r,
                                allowGatt: this.gattAllowed.has(r.id),
                                connections: this.radioGatt.countOf(r.id),
                            })),
                            gateways: this.suppliers.info(),
                            subscribers: new Set([...this.subscriptions.values()].map(s => s.subscriberId)).size,
                            subscriptions: [...this.subscriptions.values()].map(s => ({
                                subscriber: s.subscriberId,
                                subscriptionId: s.subscriptionId,
                                filter: s.filter,
                            })),
                            connections: [
                                ...this.gatt.list().map(c => ({ ...c, radio: LOCAL_RADIO })),
                                ...this.radioGatt.list(),
                            ],
                        },
                        obj.callback,
                    );
                }
                break;
            case 'scan':
                await this.handleDiagnosticScan(obj);
                break;
            case 'listHciAdapters': {
                let adapters = await listHciAdapters(this);
                if (!adapters.length) {
                    adapters = [
                        { value: 0, label: 'hci0' },
                        { value: 1, label: 'hci1' },
                    ];
                }
                // controllers other instances announced (js-controller 8) stay visible, but are marked
                const users = await bluetoothControllerUsers(this);
                adapters = adapters.map(a => ({ ...a, label: `${a.label}${usedBySuffix(users, a.label)}` }));
                // a label of the translation files, so jsonConfig translates it
                adapters.push({ value: NO_CONTROLLER, label: 'None - only remote radios (apps)' });
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, adapters, obj.callback);
                }
                break;
            }
        }
    }

    // ---- remote radios ----------------------------------------------------

    // `clientSubscribe` of an app through the web adapter's socket, handed on by
    // js-controller: a radio registers. Renewals do not get here - js-controller
    // answers them itself and restarts its heartbeat timer (see lib/radios.ts).
    private async onRadioSubscribe(info: UserInterfaceSubscribeInfo): Promise<UserInterfaceClientSubscribeReturnType> {
        const { clientId, message } = info;
        const msg = (message.message || {}) as { type?: string; data?: unknown };
        if (msg.type !== RADIO_MESSAGE_TYPE) {
            return { accepted: false, error: `Unknown message type "${String(msg.type)}"` };
        }
        const via = instanceOf(message.from);
        const result = this.radios.register(via, clientId, msg.data);
        if ('error' in result) {
            this.log.warn(`Registration of a remote radio through ${via} refused: ${result.error}`);
            return { accepted: false, error: result.error };
        }
        const { radio, isNew, replaced } = result;
        if (replaced) {
            // Its connections went with the old socket
            this.radioGatt.dropRadio(radio.id, 'the radio registered again', false);
        }
        if (isNew || replaced) {
            this.log.info(
                `Remote radio "${radio.name}" (${radio.id}${radio.device ? `, ${radio.device}` : ''}) ` +
                    `connected through ${via}${replaced ? ' again' : ''}${this.gattNote(radio)}`,
            );
            await this.checkRadioKey(radio);
            await this.radioObjects(radio, true);
            await this.updateRadioStates();
        }
        const answer: UserInterfaceClientSubscribeReturnType & {
            token: string;
            radioId: string;
            gattAllowed: boolean;
        } = {
            accepted: true,
            heartbeat: RADIO_HEARTBEAT_MS,
            token: radio.token,
            radioId: radio.id,
            // Whether the user allowed it in ioBroker; a change comes as the push { op: 'gatt' }
            gattAllowed: radio.gatt && this.gattAllowed.has(radio.id),
        };
        return answer;
    }

    // The subscription of a radio ended: its socket closed, the app unsubscribed,
    // a push found nobody subscribed, or the heartbeat passed without a renewal.
    private async onRadioUnsubscribe(info: UserInterfaceUnsubscribeInfo): Promise<void> {
        const radio = this.radios.removeClient(info.clientId);
        if (radio) {
            await this.radiosGone([radio], info.reason);
        }
    }

    // The radio a message is from: its token, and only through the socket it was handed out on.
    private radioOf(obj: ioBroker.Message, token: unknown): RemoteRadio | undefined {
        const radio = this.radios.byToken(token);
        return radio && radio.via === instanceOf(obj.from) ? radio : undefined;
    }

    private handleRadioAdvertisements(obj: ioBroker.Message): void {
        const reply = (payload: Record<string, unknown>): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        const parsed = parseRadioAdvertisements(obj.message);
        if ('error' in parsed) {
            reply({ error: parsed.error, code: parsed.code });
            return;
        }
        const radio = this.radioOf(obj, parsed.token);
        if (!radio) {
            reply({ error: 'Unknown radio - register again', code: 'UNREGISTERED' });
            return;
        }
        radio.lastSeen = Date.now();
        radio.advertisements += parsed.advertisements.length;
        for (const adv of parsed.advertisements) {
            this.dispatch(adv, radio.id);
        }
        reply({ ok: true, accepted: parsed.advertisements.length, rejected: parsed.rejected });
    }

    // `radio:result`, `radio:notify` and `radio:disconnected` of a radio (see lib/radio-gatt.ts).
    private handleRadioGattMessage(obj: ioBroker.Message): void {
        const reply = (payload: Record<string, unknown>): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        const msg = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<string, unknown>;
        const radio = this.radioOf(obj, msg.token);
        if (!radio) {
            reply({ error: 'Unknown radio - register again', code: 'UNREGISTERED' });
            return;
        }
        radio.lastSeen = Date.now();
        switch (obj.command) {
            case RADIO_RESULT:
                if (this.radioGatt.handleResult(radio, msg)) {
                    reply({ ok: true });
                } else {
                    // Came after its request timed out: the app drops what it made for it.
                    reply({ error: 'Unknown request', code: 'STALE' });
                }
                return;
            case RADIO_NOTIFY:
                this.radioGatt.handleNotify(radio, msg);
                break;
            case RADIO_DISCONNECTED:
                this.radioGatt.handleDisconnected(radio, msg);
                break;
        }
        reply({ ok: true });
    }

    // ---- receivers of other adapters --------------------------------------

    // `gateway:advertisements` of a supplier such as esphome.0 (see lib/suppliers.ts).
    private async handleGatewayAdvertisements(obj: ioBroker.Message): Promise<void> {
        const sender = instanceOf(obj.from);
        const { response, id, advertisements, cameOnline } = this.suppliers.receive(sender, obj.message);
        if (id) {
            for (const adv of advertisements) {
                this.dispatch(adv, id);
            }
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, response, obj.callback);
        }
        if (id && cameOnline) {
            this.log.info(`Gateway ${id} delivers advertisements`);
            // Its gateways go offline at once when the instance stops
            await this.watchAlive(sender);
            await this.supplierStates(this.suppliers.get(id)!);
        }
    }

    private async suppliersGone(gone: GatewayInfo[], reason: string): Promise<void> {
        for (const gateway of gone) {
            this.log.info(`Gateway ${gateway.id} is offline (${reason})`);
            await this.supplierStates(gateway);
        }
        for (const sender of new Set(gone.map(g => g.sender))) {
            await this.maybeUnwatch(sender);
        }
    }

    // `gateways.<id>.connected`. "." and ":" of the id do not get into the object id (supplierObjectId).
    private supplierStates(gateway: GatewayInfo): Promise<void> {
        this.supplierWrites = this.supplierWrites.then(async () => {
            if (this.stopping) {
                return;
            }
            const objectId = `gateways.${supplierObjectId(gateway.id)}`;
            try {
                if (gateway.connected) {
                    await this.extendObjectAsync(objectId, {
                        type: 'channel',
                        common: { name: gateway.id },
                        native: { id: gateway.id, sender: gateway.sender },
                    });
                    await this.extendObjectAsync(`${objectId}.connected`, {
                        type: 'state',
                        common: {
                            name: 'Connected',
                            type: 'boolean',
                            role: 'indicator.reachable',
                            read: true,
                            write: false,
                            def: false,
                        },
                        native: {},
                    });
                }
                await this.setStateAsync(`${objectId}.connected`, gateway.connected, true);
                if (this.noController()) {
                    await this.updateConnectionStatus();
                }
            } catch (e) {
                this.log.debug(`Objects of gateway ${gateway.id}: ${(e as Error).message}`);
            }
        });
        return this.supplierWrites;
    }

    // Without a controller of its own: whether anybody delivers advertisements.
    private hasRemoteSource(): boolean {
        return this.radios.size > 0 || this.suppliers.hasConnected();
    }

    // Forget what the radios heard long ago (random addresses rotate).
    private pruneHeard(): void {
        this.duplicates.prune();
        const limit = Date.now() - RADIO_HEARD_MS;
        for (const [address, radios] of this.heard) {
            for (const [radio, entry] of radios) {
                if (entry.ts < limit) {
                    radios.delete(radio);
                }
            }
            if (!radios.size) {
                this.heard.delete(address);
            }
        }
    }

    // Why a radio cannot connect devices (or not one that needs a write and
    // subscribe in one step), or undefined if it can.
    private radioRefusal(radioId: string, writeAndSubscribe = false): string | undefined {
        if (isSupplierId(radioId)) {
            return `Gateway ${radioId} does not connect devices`;
        }
        const radio = this.radios.get(radioId);
        if (!radio) {
            return `Radio ${radioId} is not connected`;
        }
        if (!radio.gatt) {
            return `Radio ${radioId} does not connect devices (switched off in the app, or an app without that)`;
        }
        if (!this.gattAllowed.has(radioId)) {
            return `Radio ${radioId} is not allowed to connect devices (radios.${radioId}.allowGatt)`;
        }
        if (writeAndSubscribe && !radio.writeAndSubscribe) {
            return noWriteAndSubscribe(radioId);
        }
        return undefined;
    }

    // Which radio connects a device: the one named, else the own controller where
    // it heard the device, unless a radio heard it clearly louder (chooseRadio),
    // else a radio that heard it, else the own controller as before - or,
    // without one, the first radio to hear it.
    private async pickRadio(
        address: string,
        named: unknown,
        discoverMs: number,
        writeAndSubscribe: boolean,
    ): Promise<string> {
        const local = !this.noController();
        if (typeof named === 'string' && named) {
            if (named === LOCAL_RADIO) {
                if (!local) {
                    throw new Error('No Bluetooth controller of its own (radio "local")');
                }
                return LOCAL_RADIO;
            }
            const refusal = this.radioRefusal(named, writeAndSubscribe);
            if (refusal) {
                throw new Error(refusal);
            }
            return named;
        }
        // Suppliers only deliver advertisements: that one heard the device must not end the wait for a radio
        const heard = new Map([...(this.heard.get(address) || [])].filter(([radio]) => !isSupplierId(radio)));
        const choice = chooseRadio(heard, Date.now(), local, r => this.radioRefusal(r, writeAndSubscribe));
        if (!('refusals' in choice)) {
            return choice.radio;
        }
        const refused = choice.refusals;
        if (local) {
            return LOCAL_RADIO;
        }
        if (refused.length) {
            throw new Error(`${address}: ${refused.join('; ')}`);
        }
        return new Promise<string>((resolve, reject) => {
            let waiting = this.radioWaiters.get(address);
            if (!waiting) {
                waiting = new Set();
                this.radioWaiters.set(address, waiting);
            }
            const set = waiting;
            const entry: { timer?: ioBroker.Timeout; heard?: (radio: string) => void } = {};
            const cleanup = (): void => {
                this.clearTimeout(entry.timer);
                if (entry.heard) {
                    set.delete(entry.heard);
                }
                if (!set.size) {
                    this.radioWaiters.delete(address);
                }
            };
            entry.heard = (radio: string): void => {
                if (radio !== LOCAL_RADIO && !this.radioRefusal(radio, writeAndSubscribe)) {
                    cleanup();
                    resolve(radio);
                }
            };
            entry.timer = this.setTimeout(() => {
                cleanup();
                reject(new Error(`Device ${address} not found: no radio that may connect devices heard it`));
            }, discoverMs);
            set.add(entry.heard);
        });
    }

    private async radiosGone(removed: RemoteRadio[], reason: string): Promise<void> {
        for (const radio of removed) {
            this.log.info(`Remote radio "${radio.name}" (${radio.id}) disconnected (${reason})`);
            this.radioGatt.dropRadio(radio.id, `radio ${radio.id} is gone (${reason})`, false);
            await this.radioObjects(radio, false);
        }
        if (removed.length) {
            await this.updateRadioStates();
        }
    }

    // For the log line of a registration: whether the radio connects devices.
    private gattNote(radio: RemoteRadio): string {
        if (!radio.gatt) {
            return '';
        }
        return this.gattAllowed.has(radio.id)
            ? ', connects devices'
            : `, offers to connect devices (not allowed yet: radios.${radio.id}.allowGatt)`;
    }

    // The id of a radio is no secret, its key is: an approval to connect devices
    // belongs to the key the radio had when it was given. The same id with
    // another key - another app, or the same one reinstalled - loses it.
    private async checkRadioKey(radio: RemoteRadio): Promise<void> {
        if (!radio.keyHash) {
            return;
        }
        try {
            const obj = await this.getObjectAsync(`radios.${radio.id}`);
            const stored = (obj?.native as { keyHash?: string } | undefined)?.keyHash;
            if (stored && stored !== radio.keyHash && this.gattAllowed.has(radio.id)) {
                this.log.warn(
                    `Radio ${radio.id} ("${radio.name}") registered with another key than before — ` +
                        `it may no longer connect devices until radios.${radio.id}.allowGatt is set again`,
                );
                this.gattAllowed.delete(radio.id);
                await this.setStateAsync(`radios.${radio.id}.allowGatt`, false, true);
            }
        } catch (e) {
            this.log.debug(`Key of radio ${radio.id}: ${(e as Error).message}`);
        }
    }

    // `radios.<id>` with its `connected` and `allowGatt` states; kept when the
    // radio goes, so the user sees which tablet was there and the approval stays.
    private async radioObjects(radio: RemoteRadio, connected: boolean): Promise<void> {
        if (this.stopping) {
            return;
        }
        try {
            if (connected) {
                await this.extendObjectAsync(`radios.${radio.id}`, {
                    type: 'channel',
                    common: { name: radio.name },
                    native: {
                        device: radio.device,
                        app: radio.app,
                        via: radio.via,
                        gatt: radio.gatt,
                        ...(radio.keyHash ? { keyHash: radio.keyHash } : {}),
                    },
                });
                await this.setObjectNotExistsAsync(`radios.${radio.id}.allowGatt`, {
                    type: 'state',
                    common: {
                        name: 'Allowed to connect devices',
                        type: 'boolean',
                        role: 'switch.enable',
                        read: true,
                        write: true,
                        def: false,
                    },
                    native: {},
                });
                await this.extendObjectAsync(`radios.${radio.id}.connected`, {
                    type: 'state',
                    common: {
                        name: 'Connected',
                        type: 'boolean',
                        role: 'indicator.reachable',
                        read: true,
                        write: false,
                        def: false,
                    },
                    native: {},
                });
            }
            await this.setStateAsync(`radios.${radio.id}.connected`, connected, true);
        } catch (e) {
            this.log.debug(`Objects of radio ${radio.id}: ${(e as Error).message}`);
        }
    }

    private async updateRadioStates(): Promise<void> {
        if (this.stopping) {
            return;
        }
        await this.setStateAsync('info.radios', this.radios.size, true);
        if (this.noController()) {
            await this.updateConnectionStatus();
        }
    }

    // A message to the app of a radio, through its web adapter's socket.
    private pushToRadio(radio: RemoteRadio, d: Record<string, unknown>): void {
        this.sendToUI({ clientId: radio.clientId, data: d }).catch(e =>
            this.log.debug(`Message to radio ${radio.id}: ${(e as Error).message}`),
        );
    }

    // ---- GATT proxy -------------------------------------------------------

    private async handleGatt(obj: ioBroker.Message): Promise<void> {
        const owner = this.subscriberIdFrom(obj.from);
        const reply = (payload: Record<string, unknown>): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        const msg = (obj.message || {}) as Record<string, unknown>;
        // A connection through a radio, or one of the own controller.
        const via = this.radioGatt.owns(msg.connectionId) ? this.radioGatt : this.gatt;
        try {
            let result: Record<string, unknown> = { ok: true };
            switch (obj.command) {
                case 'gattConnect': {
                    // Watch first, so a client dying mid-connect is still noticed.
                    await this.watchAlive(owner);
                    try {
                        result = { ok: true, ...(await this.gattConnect(owner, msg as unknown as GattConnectPayload)) };
                    } finally {
                        await this.maybeUnwatch(owner);
                    }
                    break;
                }
                case 'gattSubscribe':
                    await via.subscribe(owner, msg as unknown as GattSubscribePayload);
                    break;
                case 'gattUnsubscribe':
                    await via.unsubscribe(owner, msg as unknown as GattCharPayload);
                    break;
                case 'gattWrite':
                    await via.write(owner, msg as unknown as GattWritePayload);
                    break;
                case 'gattWriteAndSubscribe':
                    await via.writeAndSubscribe(owner, msg as unknown as GattWriteAndSubscribePayload);
                    break;
                case 'gattRead':
                    result = { ok: true, data: await via.read(owner, msg as unknown as GattCharPayload) };
                    break;
                case 'gattDescriptors':
                    result = {
                        ok: true,
                        descriptors: await via.descriptors(owner, msg as unknown as GattCharPayload),
                    };
                    break;
                case 'gattReadDescriptor':
                    result = {
                        ok: true,
                        data: await via.readDescriptor(owner, msg as unknown as GattDescriptorPayload),
                    };
                    break;
                case 'gattWriteDescriptor':
                    await via.writeDescriptor(owner, msg as unknown as GattDescriptorWritePayload);
                    break;
                case 'gattDisconnect':
                    await via.disconnect(owner, (msg as unknown as GattDisconnectPayload).connectionId);
                    await this.maybeUnwatch(owner);
                    break;
            }
            reply(result);
        } catch (e) {
            const message = (e as Error).message || String(e);
            // Offline devices are normal for clients — they decide what to log.
            this.log.debug(`${obj.command} from ${owner} failed: ${message}`);
            reply({ error: message });
        }
    }

    // gattConnect: through the own controller or a radio (see pickRadio).
    private async gattConnect(owner: string, payload: GattConnectPayload): Promise<Record<string, unknown>> {
        const address = String(payload?.address || '')
            .trim()
            .toLowerCase();
        const discoverMs = Math.min(parseInt(String(payload?.discoverTimeoutMs), 10) || 15000, 60000);
        const target = targetedGattDiscovery(payload);
        if (target && payload.radio !== undefined && payload.radio !== LOCAL_RADIO) {
            throw new Error('Targeted GATT discovery is supported only on the local controller');
        }
        const radioId = await this.pickRadio(
            address,
            target ? LOCAL_RADIO : payload?.radio,
            discoverMs,
            !!payload?.writeAndSubscribe,
        );
        if (radioId === LOCAL_RADIO) {
            const remote = this.radioGatt.ownerOf(address);
            if (remote) {
                throw new Error(`${address} is already connected by ${remote.owner} through radio ${remote.radio}`);
            }
            await this.openController();
            return { ...(await this.gatt.connect(owner, payload)), radio: LOCAL_RADIO };
        }
        const local = this.gatt.list().find(c => c.address === address);
        if (local) {
            throw new Error(`${address} is already connected by ${local.owner}`);
        }
        const radio = this.radios.get(radioId);
        if (!radio) {
            throw new Error(`Radio ${radioId} is not connected`);
        }
        return { ...(await this.radioGatt.connect(owner, radio, payload)) };
    }

    // MTU and ATT error fixes in noble's HCI GATT client (see noble-hci-patch.ts).
    private patchNoble(): void {
        try {
            const gattModule = require('@stoprocent/noble/lib/hci-socket/gatt.js');
            const gattClass = typeof gattModule === 'function' ? gattModule : gattModule?.Gatt;
            if (!applyNobleHciPatch(gattClass?.prototype)) {
                this.log.warn(
                    'Unknown noble version: the negotiated MTU may be too large and GATT errors show up as timeouts',
                );
            }
        } catch (e) {
            this.log.warn(`Cannot patch noble's GATT client: ${(e as Error).message}`);
        }
    }

    // Extract the instance id (e.g. "wattcycle.0") from a message `from` field.
    private subscriberIdFrom(from: string): string {
        return from.startsWith(ALIVE_PREFIX) ? from.slice(ALIVE_PREFIX.length) : from;
    }

    private async handleSubscribe(obj: ioBroker.Message): Promise<void> {
        const reply = (payload: Record<string, unknown>): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        const msg = (obj.message as SubscribePayload) || ({} as SubscribePayload);
        if (!msg.subscriptionId) {
            reply({ error: 'subscriptionId is required' });
            return;
        }
        const subscriberId = this.subscriberIdFrom(obj.from);
        const filter: BleFilter = msg.filter || {};
        if (filter.macs) {
            filter.macs = filter.macs.map(m => m.toLowerCase());
        }
        if (filter.namePrefixes) {
            // matchesPrefix() compares with the lower-cased local name
            filter.namePrefixes = filter.namePrefixes.map(p => String(p).toLowerCase());
        }
        if (isEmptyFilter(filter)) {
            this.log.warn(
                `Subscription ${subscriberId}::${msg.subscriptionId} has an empty filter — receives ALL devices`,
            );
        }

        const minIntervalMs = Math.max(0, parseInt(msg.minIntervalMs as unknown as string, 10) || 0);
        const key = `${subscriberId}::${msg.subscriptionId}`;
        const setup = this.subscriptionTable.begin(key, {
            subscriberId,
            subscriptionId: msg.subscriptionId,
            filter,
            minIntervalMs,
            lastSent: new Map(),
        });

        try {
            // Without a controller of its own the remote radios are the only source.
            const hci = this.noController() ? -1 : await this.resolveController();
            if (hci >= 0 && setup.isCurrent()) {
                await this.ensureNoble(hci);
                await this.ensureScanning();
            }
        } catch (e) {
            setup.fail();
            await this.maybeStopScanning().catch(() => undefined);
            this.log.error(`subscribe failed for ${subscriberId}: ${(e as Error).message}`);
            reply({ error: (e as Error).message });
            return;
        }

        if (!setup.isCurrent()) {
            // The scan may have started after the unsubscribe checked whether it is still needed
            await this.maybeStopScanning().catch(() => undefined);
            this.log.info(`Subscription ${key} was unsubscribed or replaced while it was set up`);
            reply({ error: 'Unsubscribed or replaced while subscribing' });
            return;
        }
        setup.complete();

        await this.watchAlive(subscriberId);
        await this.updateConnectionStatus();
        await this.updateInfoStates();
        this.log.info(`Subscribed ${key} (filter: ${JSON.stringify(filter)})`);
        reply({ ok: true, controller: this.noController() ? null : this.controllerInfo() });
    }

    private async handleUnsubscribe(obj: ioBroker.Message): Promise<void> {
        const subscriberId = this.subscriberIdFrom(obj.from);
        const msg = (obj.message as UnsubscribePayload) || {};
        if (msg.subscriptionId) {
            const key = `${subscriberId}::${msg.subscriptionId}`;
            this.subscriptions.delete(key);
            await this.maybeUnwatch(subscriberId);
            await this.updateInfoStates();
            await this.maybeStopScanning();
            this.log.info(`Unsubscribed ${key}`);
        } else {
            // "Everything of mine" — the client is shutting down, so its GATT
            // connections go too.
            await this.removeSubscriptionsFor(subscriberId);
            const closed = (await this.gatt.dropOwner(subscriberId)) + (await this.radioGatt.dropOwner(subscriberId));
            await this.maybeUnwatch(subscriberId);
            this.log.info(
                `Unsubscribed all of ${subscriberId}${closed ? ` and closed ${closed} GATT connection(s)` : ''}`,
            );
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, { ok: true }, obj.callback);
        }
    }

    private async handleDiagnosticScan(obj: ioBroker.Message): Promise<void> {
        const reply = (payload: unknown): void => {
            if (obj.callback) {
                this.sendTo(obj.from, obj.command, payload, obj.callback);
            }
        };
        const msg = (obj.message as { duration?: number; hciDevice?: number | string; namePrefixes?: string }) || {};
        const ms =
            parseInt(msg.duration as unknown as string, 10) ||
            parseInt(this.config.scanDurationMs as string, 10) ||
            8000;
        const prefixes = parsePrefixes(typeof msg.namePrefixes === 'string' ? msg.namePrefixes : undefined);

        if (this.diag) {
            reply({ error: 'A diagnostic scan is already running' });
            return;
        }

        // Claim the slot before the first await, so a second scan request
        // arriving meanwhile is rejected instead of running in parallel.
        const diag = new Map<string, { address: string; localName: string; rssi: number; radio: string }>();
        this.diag = diag;
        try {
            const controller =
                msg.hciDevice !== undefined && msg.hciDevice !== '' ? msg.hciDevice : this.config.hciDevice;
            if (
                String(controller ?? '')
                    .trim()
                    .toLowerCase() === NO_CONTROLLER
            ) {
                // Only what the remote radios deliver meanwhile.
                this.log.info(`Diagnostic scan of ${this.radios.size} remote radio(s) for ${ms} ms...`);
            } else {
                await this.openController(controller);
                await this.ensureScanning();
                this.log.info(`Diagnostic scan on hci${this.currentHci} for ${ms} ms...`);
            }
            await this.delay(ms);
            const list = [...diag.values()]
                .filter(d => matchesPrefix(d.localName, prefixes))
                .sort((a, b) => b.rssi - a.rssi);
            this.diag = null;
            // Stops only if no subscriber needs the scan — also covers the
            // last subscriber leaving while the diagnostic scan was running.
            await this.maybeStopScanning();
            this.log.info(`Diagnostic scan finished: ${list.length} device(s)`);
            reply(list);
        } catch (e) {
            this.diag = null;
            await this.maybeStopScanning().catch(() => undefined);
            reply({ error: (e as Error).message });
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<AdapterOptions> | undefined) => new BleGatewayAdapter(options);
} else {
    (() => new BleGatewayAdapter())();
}

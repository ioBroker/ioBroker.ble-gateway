"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GATT_METHODS = void 0;
exports.createWorkerRuntime = createWorkerRuntime;
exports.serveWorker = serveWorker;
// The raw HCI socket and all associated GATT objects live in this process only.
// Exiting it is the deterministic release boundary; Noble.stop() only stops polling.
const scanner_1 = require("./scanner");
const gatt_proxy_1 = require("./gatt-proxy");
const noble_hci_patch_1 = require("./noble-hci-patch");
exports.GATT_METHODS = [
    'connect',
    'subscribe',
    'unsubscribe',
    'write',
    'writeAndSubscribe',
    'read',
    'descriptors',
    'readDescriptor',
    'writeDescriptor',
    'disconnect',
    'dropOwner',
    'disconnectAll',
];
function createWorkerRuntime(noble, emit, connectionIdOffset = 0, recentMtu) {
    const timers = {
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: timer => clearTimeout(timer),
        delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
    };
    const log = {
        info: (message) => emit({ type: 'log', level: 'info', message }),
        warn: (message) => emit({ type: 'log', level: 'warn', message }),
        error: (message) => emit({ type: 'log', level: 'error', message }),
        debug: (message) => emit({ type: 'log', level: 'debug', message }),
    };
    const peripherals = new Map();
    const discoveries = new Map();
    let wanted = false;
    let preparing = false;
    let gattOps = 0;
    const resources = {};
    const state = () => {
        const { scanner, gatt } = resources;
        if (!scanner || !gatt) {
            return;
        }
        emit({
            type: 'state',
            powerState: scanner.getPowerState(),
            scanning: scanner.isScanning(),
            scanRefused: scanner.refusedStatus(),
            holding: gatt.isHoldingScan(),
            connections: gatt.list(),
        });
    };
    const scanner = new scanner_1.BleScanner(noble, log, timers, () => state());
    resources.scanner = scanner;
    const handleAdvertisement = (adv, peripheral) => {
        const now = Date.now();
        if (peripheral) {
            peripherals.set(adv.address, { peripheral, ts: now });
            // A hard cap also bounds caches with rotating privacy addresses.
            if (peripherals.size > 4096) {
                for (const [address, entry] of peripherals) {
                    if (now - entry.ts > 60000 || peripherals.size > 4096) {
                        peripherals.delete(address);
                    }
                    else {
                        break;
                    }
                }
            }
            const waiting = discoveries.get(adv.address);
            if (waiting) {
                for (const done of [...waiting]) {
                    done(peripheral);
                }
            }
        }
        emit({ type: 'advertisement', adv });
    };
    const sync = () => (wanted || discoveries.size > 0) && !preparing ? scanner.start(handleAdvertisement) : scanner.stop();
    const findPeripheral = (address, ms) => {
        const cached = peripherals.get(address);
        if (cached && Date.now() - cached.ts < 30000) {
            return Promise.resolve(cached.peripheral);
        }
        return new Promise((resolve, reject) => {
            const waiting = discoveries.get(address) ?? new Set();
            discoveries.set(address, waiting);
            const timer = {};
            const done = (peripheral, error) => {
                if (!waiting.delete(done)) {
                    return;
                }
                clearTimeout(timer.value);
                if (!waiting.size && discoveries.get(address) === waiting) {
                    discoveries.delete(address);
                }
                void sync().catch(() => undefined);
                if (error) {
                    reject(error);
                }
                else {
                    resolve(peripheral);
                }
            };
            waiting.add(done);
            timer.value = setTimeout(() => done(undefined, new Error(`${address} not seen within ${ms} ms`)), ms);
            void sync().catch(e => done(undefined, e instanceof Error ? e : new Error(String(e))));
        });
    };
    const gatt = new gatt_proxy_1.GattProxy({
        connectionIdOffset,
        rememberRequestedMtu: recentMtu ? (address, mtu, ms) => recentMtu.begin(address, mtu, ms) : undefined,
        clearRequestedMtu: recentMtu ? address => recentMtu.clear(address) : undefined,
        log,
        timers,
        findPeripheral,
        suspendScan: async () => {
            await scanner.suspend();
            state();
        },
        resumeScan: async () => {
            try {
                await scanner.resume();
            }
            finally {
                state();
            }
        },
        send: (owner, command, message) => emit({ type: 'push', owner, command, message }),
        onChange: state,
    });
    resources.gatt = gatt;
    noble.on('stateChange', state);
    const assertIdle = () => {
        // Noble sees even unsolicited kernel connections; don't exit while any
        // native link or connect is present, even if it is not owned by GattProxy.
        const binding = noble._bindings;
        if (!binding ||
            !binding._aclStreams ||
            !binding._handles ||
            !Array.isArray(binding._connectionQueue) ||
            gatt.size ||
            gattOps ||
            discoveries.size ||
            binding._pendingConnectionUuid ||
            binding._connectionQueue.length ||
            Object.keys(binding._aclStreams).length ||
            Object.keys(binding._handles).length) {
            throw Object.assign(new Error('Local Bluetooth controller has active or pending connections'), {
                code: 'BONDING_BUSY',
            });
        }
        if (typeof binding._hci?.isUserChannel !== 'function' || binding._hci.isUserChannel()) {
            throw Object.assign(new Error('BlueZ bonding requires the local raw-HCI (not user-channel) controller'), {
                code: 'BONDING_UNAVAILABLE',
            });
        }
    };
    return {
        waitPoweredOn: async () => {
            await scanner.waitPoweredOn();
            state();
        },
        start: async () => {
            wanted = true;
            await sync();
            state();
        },
        stop: async () => {
            wanted = false;
            await sync();
            state();
        },
        restart: () => scanner.restart(),
        prepareBonding: async () => {
            if (preparing) {
                throw new Error('Already preparing for Bluetooth bonding');
            }
            assertIdle();
            preparing = true;
            try {
                await scanner.stop();
                assertIdle();
                state();
            }
            catch (e) {
                preparing = false;
                await sync();
                throw e;
            }
        },
        request: async (method, args) => {
            if (preparing) {
                // prepareBonding synchronously proved GattProxy idle before
                // setting this guard, and no new GATT work can start while it
                // holds. An owner's death/unsubscribe needs no local link work.
                if (method === 'dropOwner') {
                    return 0;
                }
                throw Object.assign(new Error('Local Bluetooth bonding in progress'), { code: 'BONDING_BUSY' });
            }
            gattOps++;
            try {
                // Method names are allow-listed by both the caller and the receiver.
                return await gatt[method].apply(gatt, args);
            }
            finally {
                gattOps--;
                state();
            }
        },
        shutdown: async () => {
            wanted = false;
            await scanner.stop();
            await gatt.disconnectAll();
        },
    };
}
function serveWorker(runtime, emit) {
    process.on('disconnect', () => process.exit(0));
    process.on('message', (message) => {
        void (async () => {
            try {
                let result;
                if (exports.GATT_METHODS.includes(message.method)) {
                    result = await runtime.request(message.method, message.args);
                }
                else {
                    switch (message.method) {
                        case 'waitPoweredOn':
                            await runtime.waitPoweredOn();
                            break;
                        case 'start':
                            await runtime.start();
                            break;
                        case 'stop':
                            await runtime.stop();
                            break;
                        case 'restart':
                            await runtime.restart();
                            break;
                        case 'prepareBonding':
                            await runtime.prepareBonding();
                            break;
                        case 'shutdown':
                            await runtime.shutdown();
                            break;
                        default:
                            throw new Error('Unknown raw controller operation');
                    }
                }
                emit({ type: 'reply', id: message.id, result });
            }
            catch (e) {
                emit({
                    type: 'reply',
                    id: message.id,
                    error: e instanceof Error ? e.message : String(e),
                    code: e?.code,
                });
            }
        })();
    });
}
function run() {
    // Exactly the previous binding, in a dedicated process rather than the adapter's process.
    const nobleModule = require('@stoprocent/noble');
    const gattClass = require('@stoprocent/noble/lib/hci-socket/gatt.js');
    let advertisementsQueued = 0;
    const emit = (event) => {
        if (!process.connected) {
            return;
        }
        const advertisement = event.type === 'advertisement';
        if (advertisement && advertisementsQueued >= 1024) {
            return;
        }
        if (advertisement) {
            advertisementsQueued++;
        }
        try {
            process.send?.(event, () => {
                if (advertisement) {
                    advertisementsQueued--;
                }
            });
        }
        catch {
            if (advertisement) {
                advertisementsQueued--;
            }
        }
    };
    const recentMtu = new noble_hci_patch_1.RecentMtuRequests();
    if (!(0, noble_hci_patch_1.applyNobleHciPatch)(gattClass?.prototype, address => recentMtu.take(address), mtu => emit({
        type: 'log',
        level: 'debug',
        message: `late HCI connection: restored requested ATT MTU ${mtu} (Noble default 256)`,
    }))) {
        emit({ type: 'log', level: 'warn', message: 'Unknown noble version: ATT diagnostics may be unavailable' });
    }
    process.env.NOBLE_REPORT_ALL_HCI_EVENTS ??= '1';
    const noble = nobleModule.withBindings('hci', { deviceId: Number(process.argv[2]) });
    const runtime = createWorkerRuntime(noble, emit, Number(process.argv[3] ?? 0), recentMtu);
    serveWorker(runtime, emit);
}
if (require.main === module) {
    run();
}
//# sourceMappingURL=raw-controller-worker.js.map
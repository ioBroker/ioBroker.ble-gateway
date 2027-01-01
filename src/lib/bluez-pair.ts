// Explicit maintenance-mode BlueZ pairing. The caller must have released its
// local native HCI controller before invoking this helper. No shell, default
// agent, removal of bonds, or change to Bluetooth power/discoverability.
import type * as Dbus from 'dbus-next';

const BLUEZ = 'org.bluez';
const ADAPTER = 'org.bluez.Adapter1';
const DEVICE = 'org.bluez.Device1';
const MANAGER = 'org.freedesktop.DBus.ObjectManager';
const PROPS = 'org.freedesktop.DBus.Properties';
const DBUS = 'org.freedesktop.DBus';
const DISCOVERY_MS = 12000;
const PAIR_MS = 30000;
const CLEANUP_MS = 5000;
const TEMP_PAIRABLE_SECONDS = 45;

type Properties = Record<string, Dbus.Variant>;
type Objects = Record<string, Record<string, Properties>>;
type PairStage =
    | 'systemBus'
    | 'bluezOwner'
    | 'objectManager'
    | 'initialIdle'
    | 'initialStatus'
    | 'discoverySignals'
    | 'discoveryFilter'
    | 'startDiscovery'
    | 'freshAdvertisement'
    | 'verifyDiscovery'
    | 'stopDiscovery'
    | 'idleAfterDiscovery'
    | 'deviceProxy'
    | 'registerAgent'
    | 'pairableStatus'
    | 'temporaryPairableTimeout'
    | 'temporaryPairable'
    | 'idleBeforePair'
    | 'pair'
    | 'verifyBond'
    | 'disconnectPairingLink'
    | 'verifyFinalIdle'
    | 'cancelPairing'
    | 'cleanupDiscovery'
    | 'restorePairable'
    | 'unregisterAgent'
    | 'cleanupIdle'
    | 'closeSystemBus';
export interface PairDiagnostic {
    stage: PairStage;
    state: 'started' | 'completed' | 'failed';
    durationMs?: number;
    code?: string;
    dbusError?: string;
    detail?: string;
}

const SAFE_DBUS_ERRORS = new Set([
    'org.bluez.Error.Failed',
    'org.bluez.Error.NotReady',
    'org.bluez.Error.NotAuthorized',
    'org.bluez.Error.NotPermitted',
    'org.bluez.Error.NotSupported',
    'org.bluez.Error.InvalidArguments',
    'org.bluez.Error.AlreadyExists',
    'org.bluez.Error.DoesNotExist',
    'org.bluez.Error.InProgress',
    'org.bluez.Error.AlreadyConnected',
    'org.bluez.Error.NotConnected',
    'org.bluez.Error.ConnectionAttemptFailed',
    'org.bluez.Error.AuthenticationCanceled',
    'org.bluez.Error.AuthenticationFailed',
    'org.bluez.Error.AuthenticationRejected',
    'org.bluez.Error.AuthenticationTimeout',
    'org.bluez.Error.Rejected',
    'org.freedesktop.DBus.Error.AccessDenied',
    'org.freedesktop.DBus.Error.ServiceUnknown',
    'org.freedesktop.DBus.Error.NameHasNoOwner',
    'org.freedesktop.DBus.Error.NoReply',
    'org.freedesktop.DBus.Error.UnknownObject',
    'org.freedesktop.DBus.Error.UnknownMethod',
    'org.freedesktop.DBus.Error.UnknownInterface',
    'org.freedesktop.DBus.Error.UnknownProperty',
    'org.freedesktop.DBus.Error.InvalidArgs',
    'org.freedesktop.DBus.Error.Disconnected',
]);

// Only known, non-identifying static messages/categories may leave this module.
// Never log raw DBus messages, paths, peer names, access material or passkeys.
const SAFE_DETAILS = [
    ['active or unverified BlueZ connection', 'active or unverified BlueZ link'],
    ['already discovering devices', 'BlueZ discovery still active'],
    ['external discovery or connections', 'external BlueZ discovery or connection'],
    ['controller identity unavailable or changed', 'selected controller identity unavailable or changed'],
    ['Selected BlueZ controller is unavailable', 'selected controller not powered or absent'],
    ['Exact local Bluetooth device not verified', 'device identity/status not verified'],
    ['cannot report persistent bonding status', 'persistent bond status unavailable'],
    ['not freshly discovered', 'fresh advertisement not received'],
    ['pairing mode is disabled', 'pairable mode disabled'],
    ['pairing settings changed externally', 'pairable settings changed externally'],
    ['pairing window could not be closed', 'temporary pairable window still active'],
    ['pairing timeout could not be restored', 'pairable timeout restoration not verified'],
    ['bonding status changed externally', 'bond changed externally'],
    ['pairing link is still open', 'pairing link still open'],
    ['did not establish a persistent bond', 'persistent bond not established'],
    ['Persistent bond not verified', 'persistent bond not verified'],
    ['No pairing in progress', 'no pairing in progress'],
    ['not in progress', 'operation not in progress'],
    ['Operation not permitted', 'operation not permitted'],
    ['Permission denied', 'permission denied'],
    ['AccessDenied', 'access denied'],
    ['ConnectionAttemptFailed', 'connection attempt failed'],
    ['le-connection-abort-by-local', 'LE connection aborted locally'],
    ['Authentication Failed', 'authentication failed'],
    ['timed out', 'timeout'],
    ['Pairing cancelled', 'cancelled'],
] as const;

function diagnosticFailure(error: unknown, depth = 0): Pick<PairDiagnostic, 'code' | 'dbusError' | 'detail'> {
    if (!(error instanceof Error)) {
        return { detail: 'non-Error failure' };
    }
    const source = error as Error & { code?: string; type?: string };
    const details: Pick<PairDiagnostic, 'code' | 'dbusError' | 'detail'> = {};
    if (
        typeof source.code === 'string' &&
        /^(?:BONDING_[A-Z_]{1,32}|INVALID_ADDRESS|EACCES|EPERM|ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT)$/.test(
            source.code,
        )
    ) {
        details.code = source.code;
    }
    const dbusError = source.type ?? source.name;
    if (SAFE_DBUS_ERRORS.has(dbusError)) {
        details.dbusError = dbusError;
    }
    const message = source.message.toLowerCase();
    details.detail =
        SAFE_DETAILS.find(([pattern]) => message.includes(pattern.toLowerCase()))?.[1] ??
        'unclassified failure (raw details suppressed)';
    if (source.cause instanceof Error && !details.dbusError && depth < 2) {
        const cause = diagnosticFailure(source.cause, depth + 1);
        details.dbusError = cause.dbusError;
        if (details.detail.startsWith('unclassified')) {
            details.detail = cause.detail;
        }
    }
    return details;
}

export interface PairOptions {
    /** Controller identity from the preflight, to detect hci index reuse. */
    controllerAddress?: string;
    name?: string;
    allowTemporaryPairable?: boolean;
    signal?: AbortSignal;
    diagnostic?: (event: PairDiagnostic) => void;
}
export interface PairResult {
    paired: boolean;
    bonded: boolean;
    newlyBonded: boolean;
    /** Internal handover state; not part of the gateway response. */
    resumeDeferred?: true;
}

function fail(code: string, message: string, cause?: unknown): Error {
    return Object.assign(new Error(message, { cause }), { code });
}

function value(props: Properties | undefined, key: string): unknown {
    return props?.[key]?.value;
}

function status(props: Properties | undefined): Pick<PairResult, 'paired' | 'bonded'> {
    const paired = value(props, 'Paired');
    const bonded = value(props, 'Bonded');
    if (typeof paired !== 'boolean' || typeof bonded !== 'boolean') {
        throw fail('BONDING_UNAVAILABLE', 'BlueZ cannot report persistent bonding status');
    }
    return { paired, bonded };
}

function bounded<T>(promise: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const resources: { timer?: ReturnType<typeof setTimeout>; abort?: () => void } = {};
        const finish = (): void => {
            clearTimeout(resources.timer);
            if (resources.abort) {
                signal?.removeEventListener('abort', resources.abort);
            }
        };
        resources.abort = (): void => {
            finish();
            reject(fail('BONDING_CANCELLED', 'Pairing cancelled'));
        };
        resources.timer = setTimeout(() => {
            finish();
            reject(fail('BONDING_TIMEOUT', message));
        }, ms);
        promise.then(
            result => {
                finish();
                resolve(result);
            },
            error => {
                finish();
                reject(error instanceof Error ? error : fail('BONDING_FAILED', String(error), error));
            },
        );
        signal?.addEventListener('abort', resources.abort, { once: true });
        if (signal?.aborted) {
            resources.abort();
        }
    });
}

async function bluezOwner(bus: Dbus.MessageBus, dbus: typeof Dbus): Promise<string> {
    // Resolve only the running service's unique bus name. Do not autostart bluetoothd.
    const reply = await bus.call(
        new dbus.Message({
            destination: DBUS,
            path: '/org/freedesktop/DBus',
            interface: DBUS,
            member: 'GetNameOwner',
            signature: 's',
            body: [BLUEZ],
        }),
    );
    const name = reply?.body?.[0];
    if (typeof name !== 'string' || !name.startsWith(':')) {
        throw fail('BONDING_UNAVAILABLE', 'BlueZ service is not running');
    }
    return name;
}

/** Check only explicit BlueZ status. Unknown status is not evidence of external activity. */
function externalActivity(objects: Objects, adapterPath: string, ownDevicePath?: string): boolean {
    const adapter = objects[adapterPath]?.[ADAPTER];
    const discovering = value(adapter, 'Discovering');
    if (value(adapter, 'Powered') !== true || typeof discovering !== 'boolean') {
        throw fail('BONDING_UNAVAILABLE', 'Selected BlueZ controller is unavailable');
    }
    let busy = discovering;
    if (ownDevicePath && value(objects[ownDevicePath]?.[DEVICE], 'Connected') !== false) {
        throw fail('BONDING_RECOVERY_REQUIRED', 'BlueZ pairing link is still open or unverified');
    }
    for (const [path, props] of Object.entries(objects)) {
        if (!path.startsWith(`${adapterPath}/dev_`) || !props[DEVICE] || path === ownDevicePath) {
            continue;
        }
        const connected = value(props[DEVICE], 'Connected');
        if (typeof connected !== 'boolean') {
            throw fail(
                'BONDING_UNAVAILABLE',
                'Local Bluetooth controller has an active or unverified BlueZ connection',
            );
        }
        busy ||= connected;
    }
    return busy;
}

function verifyNoLinks(objects: Objects, adapterPath: string): void {
    if (
        Object.entries(objects).some(
            ([path, props]) =>
                path.startsWith(`${adapterPath}/dev_`) && props[DEVICE] && value(props[DEVICE], 'Connected') !== false,
        )
    ) {
        throw fail('BONDING_BUSY', 'Local Bluetooth controller has an active or unverified BlueZ connection');
    }
}

function verifyIdle(objects: Objects, adapterPath: string): void {
    if (externalActivity(objects, adapterPath)) {
        throw fail('BONDING_BUSY', 'Selected BlueZ controller has external discovery or connections');
    }
}

/**
 * BlueZ may acknowledge StopDiscovery/Disconnect before publishing the idle state.
 * Retry only read-only verification of the same controller for a bounded period.
 * After our own work is verified gone, confirmed external activity can defer reopening.
 */
async function verifyIdleSettled(
    manage: () => Promise<Objects>,
    adapterPath: string,
    ownDevicePath?: string,
    allowExternal = false,
): Promise<{ objects: Objects; externalBusy: boolean }> {
    const deadline = Date.now() + 2500;
    for (;;) {
        try {
            const objects = await bounded(manage(), Math.max(1, deadline - Date.now()), 'BlueZ idle check timed out');
            const busy = externalActivity(objects, adapterPath, ownDevicePath);
            if (!busy || allowExternal) {
                return { objects, externalBusy: busy };
            }
            throw fail('BONDING_BUSY', 'Selected BlueZ controller has external discovery or connections');
        } catch (e) {
            const code = (e as { code?: string })?.code;
            if ((code !== 'BONDING_BUSY' && code !== 'BONDING_RECOVERY_REQUIRED') || Date.now() >= deadline) {
                throw e;
            }
            await new Promise(resolve => setTimeout(resolve, Math.min(150, Math.max(1, deadline - Date.now()))));
        }
    }
}

function controllerAddress(objects: Objects, adapterPath: string, expected?: string): string {
    const address = value(objects[adapterPath]?.[ADAPTER], 'Address');
    if (
        typeof address !== 'string' ||
        !/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i.test(address) ||
        (expected !== undefined && address.toLowerCase() !== expected.toLowerCase())
    ) {
        throw fail('BONDING_UNAVAILABLE', 'Selected BlueZ controller identity unavailable or changed');
    }
    return address.toLowerCase();
}

/** Read-only preflight before releasing the raw worker. Never starts BlueZ or discovery. */
export async function assertBluezControllerIdle(
    hci: number,
    dbusFactory: () => typeof Dbus = () => require('dbus-next'),
    signal?: AbortSignal,
    expectedAddress?: string,
): Promise<string> {
    if (!Number.isSafeInteger(hci) || hci < 0) {
        throw fail('INVALID_ADDRESS', 'Invalid local Bluetooth controller');
    }
    let bus: Dbus.MessageBus | undefined;
    try {
        const dbus = dbusFactory();
        bus = dbus.systemBus();
        bus.on('error', () => undefined);
        const owner = await bounded(bluezOwner(bus, dbus), CLEANUP_MS, 'BlueZ owner lookup timed out', signal);
        const root = await bounded(bus.getProxyObject(owner, '/'), CLEANUP_MS, 'BlueZ proxy lookup timed out', signal);
        const objects = (await bounded(
            Promise.resolve(root.getInterface(MANAGER).GetManagedObjects()),
            CLEANUP_MS,
            'BlueZ controller status timed out',
            signal,
        )) as Objects;
        const path = `/org/bluez/hci${hci}`;
        const address = controllerAddress(objects, path, expectedAddress);
        verifyIdle(objects, path);
        return address;
    } catch (error) {
        if (error instanceof Error && 'code' in error) {
            throw error;
        }
        throw fail('BONDING_UNAVAILABLE', 'Could not verify local BlueZ controller idle', error);
    } finally {
        bus?.disconnect();
    }
}

/**
 * Pair a single, freshly discovered peripheral on an idle local controller.
 * The optional D-Bus factory is injectable for unit tests; production loads lazily.
 */
export async function pairLocalBluez(
    hci: number,
    address: string,
    options: PairOptions,
    dbusFactory: () => typeof Dbus = () => require('dbus-next'),
): Promise<PairResult> {
    if (!Number.isSafeInteger(hci) || hci < 0 || !/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i.test(address)) {
        throw fail('INVALID_ADDRESS', 'Invalid local Bluetooth controller or address');
    }
    if (
        options.name !== undefined &&
        (typeof options.name !== 'string' || !options.name || options.name.length > 248)
    ) {
        throw fail('INVALID_ADDRESS', 'Invalid Bluetooth device name');
    }
    if (options.signal?.aborted) {
        throw fail('BONDING_CANCELLED', 'Pairing cancelled');
    }
    const report = (event: PairDiagnostic): void => {
        try {
            options.diagnostic?.(event);
        } catch {
            /* telemetry must not affect pairing */
        }
    };
    let stage: PairStage = 'systemBus';
    let startedAt = Date.now();
    const startStage = (next: PairStage): void => {
        report({ stage, state: 'completed', durationMs: Date.now() - startedAt });
        stage = next;
        startedAt = Date.now();
        report({ stage, state: 'started' });
    };
    report({ stage, state: 'started' });
    let dbus: typeof Dbus;
    let bus: Dbus.MessageBus;
    try {
        dbus = dbusFactory();
        bus = dbus.systemBus();
    } catch (error) {
        report({ stage, state: 'failed', durationMs: Date.now() - startedAt, ...diagnosticFailure(error) });
        throw fail('BONDING_RECOVERY_REQUIRED', 'BlueZ system bus unavailable after controller handover', error);
    }
    bus.on('error', () => undefined);
    const adapterPath = `/org/bluez/hci${hci}`;
    const devicePath = `${adapterPath}/dev_${address.toUpperCase().replace(/:/g, '_')}`;
    let finished = false;
    const stopped = (): boolean => finished || options.signal?.aborted === true;
    const assertActive = (): void => {
        if (stopped()) {
            throw fail('BONDING_CANCELLED', 'Pairing cancelled');
        }
    };
    let stopDiscovery: (() => Promise<unknown>) | undefined;
    let cancelPairing: (() => Promise<unknown>) | undefined;
    let unregister: (() => Promise<unknown>) | undefined;
    let restorePairable: (() => Promise<void>) | undefined;
    let pairDispatched = false;
    let pairLinkCleared = false;
    let discoveryStartPending = false;
    let agentRegisterPending = false;
    let resumeDeferred = false;
    let manager: Dbus.ClientInterface | undefined;
    let owner: string;
    let selectedController = options.controllerAddress;
    const call = (path: string, iface: string): Promise<Dbus.ClientInterface> =>
        bus.getProxyObject(owner, path).then(object => object.getInterface(iface));
    const manage = async (): Promise<Objects> => {
        if (!manager) {
            throw fail('BONDING_UNAVAILABLE', 'BlueZ object manager unavailable');
        }
        const objects = (await manager.GetManagedObjects()) as Objects;
        selectedController = controllerAddress(objects, adapterPath, selectedController);
        return objects;
    };
    const verifyDevice = (objects: Objects): Properties => {
        const properties = objects[devicePath]?.[DEVICE];
        if (
            !properties ||
            String(value(properties, 'Address')).toUpperCase() !== address.toUpperCase() ||
            value(properties, 'Adapter') !== adapterPath ||
            (options.name !== undefined && value(properties, 'Name') !== options.name)
        ) {
            throw fail('BONDING_UNAVAILABLE', 'Exact local Bluetooth device not verified');
        }
        return properties;
    };
    const operation = async (): Promise<PairResult> => {
        assertActive();
        startStage('bluezOwner');
        owner = await bluezOwner(bus, dbus);
        assertActive();
        startStage('objectManager');
        manager = await call('/', MANAGER);
        startStage('initialIdle');
        let objects = await manage();
        verifyIdle(objects, adapterPath);
        startStage('initialStatus');
        const initial = objects[devicePath]?.[DEVICE];
        if (initial) {
            const previous = status(verifyDevice(objects));
            if (previous.bonded || previous.paired) {
                // Never delete/repair an existing or partial bond automatically.
                return { ...previous, newlyBonded: false };
            }
        }

        // Wait for this exact device to be freshly advertised by BlueZ. A
        // cached Device1 entry alone is not proof of present reachability.
        startStage('discoverySignals');
        let fresh = false;
        const onMessage = (msg: Dbus.Message): void => {
            if (msg.sender !== owner) {
                return;
            }
            if (
                msg.interface === MANAGER &&
                msg.member === 'InterfacesAdded' &&
                msg.body?.[0] === devicePath &&
                msg.body?.[1]?.[DEVICE]
            ) {
                fresh = true;
            }
            if (
                msg.path === devicePath &&
                msg.interface === PROPS &&
                msg.member === 'PropertiesChanged' &&
                msg.body?.[0] === DEVICE &&
                ['RSSI', 'ManufacturerData', 'ServiceData', 'AdvertisingData'].some(key => key in (msg.body?.[1] || {}))
            ) {
                fresh = true;
            }
        };
        bus.on('message', onMessage);
        const addMatch = (rule: string): Promise<Dbus.Message | null> =>
            bus.call(
                new dbus.Message({
                    destination: DBUS,
                    path: '/org/freedesktop/DBus',
                    interface: DBUS,
                    member: 'AddMatch',
                    signature: 's',
                    body: [rule],
                }),
            );
        await addMatch(`type='signal',sender='${owner}',interface='${MANAGER}',member='InterfacesAdded'`);
        await addMatch(
            `type='signal',sender='${owner}',path='${devicePath}',interface='${PROPS}',member='PropertiesChanged'`,
        );
        const adapter = await call(adapterPath, ADAPTER);
        objects = await manage();
        verifyNoLinks(objects, adapterPath);
        verifyIdle(objects, adapterPath);
        // This filter/session belongs to our D-Bus connection only.
        assertActive();
        startStage('discoveryFilter');
        await adapter.SetDiscoveryFilter({
            Transport: new dbus.Variant('s', 'le'),
            DuplicateData: new dbus.Variant('b', true),
        });
        assertActive();
        // Closing our bus releases even a session whose reply races cancellation.
        startStage('startDiscovery');
        discoveryStartPending = true;
        await adapter.StartDiscovery();
        stopDiscovery = async () => {
            await adapter.StopDiscovery();
            discoveryStartPending = false;
        };
        assertActive();
        startStage('freshAdvertisement');
        const until = Date.now() + DISCOVERY_MS;
        while (!fresh && Date.now() < until) {
            assertActive();
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        bus.removeListener('message', onMessage);
        if (!fresh) {
            throw fail('BONDING_UNAVAILABLE', 'Device not freshly discovered by BlueZ');
        }
        assertActive();
        objects = await manage();
        verifyNoLinks(objects, adapterPath);
        startStage('verifyDiscovery');
        const before = status(verifyDevice(objects));
        if (before.paired || before.bonded) {
            return { ...before, newlyBonded: false };
        }
        if (stopDiscovery) {
            startStage('stopDiscovery');
            await stopDiscovery();
            stopDiscovery = undefined;
            startStage('idleAfterDiscovery');
            await verifyIdleSettled(manage, adapterPath);
        }
        assertActive();
        startStage('deviceProxy');
        const device = await call(devicePath, DEVICE);
        const agentManager = await call('/org/bluez', 'org.bluez.AgentManager1');
        const adapterProps = await call(adapterPath, PROPS);
        const agentPath = `/org/iobroker/ble_gateway/agent_${process.pid}`;
        class Agent extends dbus.interface.Interface {
            constructor() {
                super('org.bluez.Agent1');
            }
            Release(): void {
                // The bus will also remove its registration when disconnected.
            }
            Cancel(): void {
                // The running Pair method reports cancellation.
            }
            private verify(target: string): void {
                if (stopped() || target !== devicePath) {
                    throw new dbus.DBusError('org.bluez.Error.Rejected', 'Unexpected device');
                }
            }
            RequestAuthorization(target: string): void {
                this.verify(target);
            }
            RequestConfirmation(target: string, _passkey: number): void {
                this.verify(target);
            }
            AuthorizeService(): void {
                throw new dbus.DBusError('org.bluez.Error.Rejected', 'Service authorization is not requested');
            }
            RequestPinCode(): string {
                throw new dbus.DBusError('org.bluez.Error.Rejected', 'PIN pairing is not supported');
            }
            RequestPasskey(): number {
                throw new dbus.DBusError('org.bluez.Error.Rejected', 'Passkey pairing is not supported');
            }
        }
        Agent.configureMembers({
            methods: {
                Release: {},
                Cancel: {},
                RequestAuthorization: { inSignature: 'o' },
                RequestConfirmation: { inSignature: 'ou' },
                AuthorizeService: { inSignature: 'os' },
                RequestPinCode: { inSignature: 'o', outSignature: 's' },
                RequestPasskey: { inSignature: 'o', outSignature: 'u' },
            },
        });
        assertActive();
        bus.export(agentPath, new Agent());
        startStage('registerAgent');
        agentRegisterPending = true;
        await agentManager.RegisterAgent(agentPath, 'NoInputNoOutput');
        unregister = async () => {
            await agentManager.UnregisterAgent(agentPath);
            agentRegisterPending = false;
        };
        assertActive();
        const get = async (name: string): Promise<unknown> => (await adapterProps.Get(ADAPTER, name))?.value;
        const setTimeoutProperty = (seconds: number): Promise<unknown> =>
            adapterProps.Set(ADAPTER, 'PairableTimeout', new dbus.Variant('u', seconds));
        const setPairable = (enabled: boolean): Promise<unknown> =>
            adapterProps.Set(ADAPTER, 'Pairable', new dbus.Variant('b', enabled));
        startStage('pairableStatus');
        const initiallyPairable = await get('Pairable');
        if (initiallyPairable !== true) {
            if (initiallyPairable !== false || options.allowTemporaryPairable !== true) {
                throw fail('BONDING_PAIRABLE_DISABLED', 'Controller pairing mode is disabled');
            }
            const previousTimeout = await get('PairableTimeout');
            if (
                typeof previousTimeout !== 'number' ||
                !Number.isInteger(previousTimeout) ||
                previousTimeout < 0 ||
                previousTimeout > 0xffffffff
            ) {
                throw fail('BONDING_PAIRABLE_DISABLED', 'Cannot establish a bounded temporary pairing window');
            }
            let enableAttempted = false;
            restorePairable = async (): Promise<void> => {
                const currentTimeout = await get('PairableTimeout');
                if (currentTimeout !== TEMP_PAIRABLE_SECONDS) {
                    if (!enableAttempted && currentTimeout === previousTimeout && (await get('Pairable')) === false) {
                        return;
                    }
                    throw new Error('Controller pairing settings changed externally; not overwritten');
                }
                if (enableAttempted && (await get('Pairable')) === true) {
                    await setPairable(false);
                }
                if ((await get('Pairable')) !== false) {
                    throw new Error('Temporary pairing window could not be closed; bounded timeout remains active');
                }
                if (previousTimeout !== TEMP_PAIRABLE_SECONDS) {
                    await setTimeoutProperty(previousTimeout);
                }
                if ((await get('PairableTimeout')) !== previousTimeout) {
                    throw new Error('Controller pairing timeout could not be restored');
                }
            };
            assertActive();
            startStage('temporaryPairableTimeout');
            await setTimeoutProperty(TEMP_PAIRABLE_SECONDS);
            assertActive();
            if ((await get('PairableTimeout')) !== TEMP_PAIRABLE_SECONDS || (await get('Pairable')) !== false) {
                throw new Error('Could not establish a bounded temporary pairing window');
            }
            assertActive();
            enableAttempted = true;
            startStage('temporaryPairable');
            await setPairable(true);
            assertActive();
            if ((await get('Pairable')) !== true) {
                throw new Error('BlueZ refused the temporary pairing window');
            }
        }
        assertActive();
        startStage('idleBeforePair');
        objects = await manage();
        verifyIdle(objects, adapterPath);
        if (status(verifyDevice(objects)).paired || status(verifyDevice(objects)).bonded) {
            throw fail('BONDING_BUSY', 'Device bonding status changed externally');
        }
        const bluezReply = (error: unknown): error is Dbus.DBusError =>
            error instanceof Error &&
            (error as Dbus.DBusError).reply?.sender === owner &&
            SAFE_DBUS_ERRORS.has((error as Dbus.DBusError).type) &&
            (error as Dbus.DBusError).type.startsWith('org.bluez.Error.');
        cancelPairing = async (): Promise<void> => {
            try {
                await device.CancelPairing();
            } catch (e) {
                // A definitive reply saying no pairing exists is already
                // canceled. The final controller-idle check remains mandatory.
                if (
                    bluezReply(e) &&
                    (e.type === 'org.bluez.Error.DoesNotExist' ||
                        (e.type === 'org.bluez.Error.Failed' &&
                            /^(?:no pairing in progress|no pending pairing)\.?$/i.test(e.text)))
                ) {
                    return;
                }
                throw e;
            }
        };
        pairDispatched = true;
        startStage('pair');
        try {
            await bounded(Promise.resolve(device.Pair()), PAIR_MS, 'BlueZ pairing timed out', options.signal);
            cancelPairing = undefined;
        } catch (e) {
            // A terminal method-error reply from the same unique BlueZ server
            // proves our Pair method returned. Do not send a redundant cancel
            // (which itself fails if no pairing remains). A local timeout,
            // abort, transport error or unverifiable sender does not prove this.
            if (bluezReply(e)) {
                cancelPairing = undefined;
                if (e.type === 'org.bluez.Error.InProgress') {
                    // This is another pairing request, not ours to cancel.
                    throw fail('BONDING_RECOVERY_REQUIRED', 'Another Bluetooth pairing is already in progress', e);
                }
            }
            throw e;
        }
        assertActive();
        objects = await manage();
        startStage('verifyBond');
        const paired = status(verifyDevice(objects));
        if (!paired.paired || !paired.bonded) {
            throw fail('BONDING_FAILED', 'BlueZ did not establish a persistent bond');
        }
        // Only this operation's newly paired device has ever been allowed to
        // connect. Never disconnect a pre-existing or different device.
        if (value(objects[devicePath]?.[DEVICE], 'Connected') === true) {
            startStage('disconnectPairingLink');
            try {
                await device.Disconnect();
            } catch (error) {
                throw fail('BONDING_RECOVERY_REQUIRED', 'Could not verify pairing link disconnect', error);
            }
        }
        assertActive();
        startStage('verifyFinalIdle');
        const settled = await verifyIdleSettled(manage, adapterPath, devicePath, true);
        objects = settled.objects;
        const final = status(verifyDevice(objects));
        pairLinkCleared = true;
        if (!final.paired || !final.bonded) {
            throw fail('BONDING_FAILED', 'Persistent bond not verified');
        }
        return { ...final, newlyBonded: true };
    };
    let result: PairResult | undefined;
    let error: unknown;
    let cleanupError: unknown;
    const clean = async (cleanupStage: PairStage, step: (() => Promise<unknown>) | undefined): Promise<void> => {
        if (step) {
            const at = Date.now();
            report({ stage: cleanupStage, state: 'started' });
            try {
                await bounded(Promise.resolve(step()), CLEANUP_MS, 'BlueZ cleanup timed out');
                report({ stage: cleanupStage, state: 'completed', durationMs: Date.now() - at });
            } catch (e) {
                report({ stage: cleanupStage, state: 'failed', durationMs: Date.now() - at, ...diagnosticFailure(e) });
                cleanupError ??= e;
            }
        }
    };
    try {
        result = await bounded(operation(), 55000, 'BlueZ bonding timed out', options.signal);
        report({ stage, state: 'completed', durationMs: Date.now() - startedAt });
    } catch (e) {
        report({ stage, state: 'failed', durationMs: Date.now() - startedAt, ...diagnosticFailure(e) });
        error = e;
    } finally {
        finished = true;
        // Closing the bus always relinquishes an agent and discovery session.
        // Cancellation must precede verifying that the ACL is gone.
        await clean('cancelPairing', cancelPairing);
        await clean('cleanupDiscovery', stopDiscovery);
        await clean('restorePairable', restorePairable);
        await clean('unregisterAgent', unregister);
        if (discoveryStartPending || agentRegisterPending) {
            cleanupError ??= new Error('Own BlueZ discovery or agent teardown is unverified');
        }
        if (manager || pairDispatched) {
            await clean('cleanupIdle', async () => {
                const settled = await verifyIdleSettled(
                    manage,
                    adapterPath,
                    pairDispatched && !pairLinkCleared ? devicePath : undefined,
                    true,
                );
                if (pairDispatched) {
                    verifyDevice(settled.objects);
                }
                if (result?.newlyBonded) {
                    const verified = status(verifyDevice(settled.objects));
                    if (!verified.paired || !verified.bonded) {
                        throw fail('BONDING_RECOVERY_REQUIRED', 'Persistent bond not verified');
                    }
                }
                resumeDeferred = settled.externalBusy;
            });
        } else {
            // The caller already released the raw HCI worker when entering
            // this helper. Without a BlueZ snapshot, resuming it is unsafe.
            cleanupError ??= error ?? new Error('BlueZ controller status unavailable');
        }
        try {
            report({ stage: 'closeSystemBus', state: 'started' });
            bus.disconnect();
            report({ stage: 'closeSystemBus', state: 'completed' });
        } catch (e) {
            report({ stage: 'closeSystemBus', state: 'failed', ...diagnosticFailure(e) });
            cleanupError ??= e;
        }
    }
    if (cleanupError) {
        throw fail(
            'BONDING_RECOVERY_REQUIRED',
            'Could not verify clean BlueZ teardown; check controller before use',
            cleanupError,
        );
    }
    if (!result) {
        const failure =
            error instanceof Error && 'code' in error
                ? error
                : fail('BONDING_FAILED', error instanceof Error ? error.message : 'BlueZ pairing failed', error);
        // Never allow an ambiguous own failure to become recoverable external activity.
        if (resumeDeferred && (failure as { code?: string }).code !== 'BONDING_RECOVERY_REQUIRED') {
            Object.assign(failure, { resumeDeferred: true });
        }
        throw failure;
    }
    return resumeDeferred ? { ...result, resumeDeferred: true } : result;
}

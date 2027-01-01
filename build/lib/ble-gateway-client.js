"use strict";
// ---------------------------------------------------------------------------
// ble-gateway client helper — COPY THIS FILE INTO YOUR OWN ADAPTER.
//
// It lets any ioBroker adapter receive BLE advertisement packets from the
// central `ble-gateway` adapter without owning the HCI controller itself.
//
// Usage in your adapter:
//
//   import { BleGatewayClient } from './lib/ble-gateway-client';
//
//   class MyAdapter extends Adapter {
//       private ble = new BleGatewayClient(this);
//
//       constructor(options) {
//           super({
//               ...options,
//               message:     obj          => this.onMessage(obj),
//               stateChange: (id, state)  => this.ble.handleStateChange(id, state),
//               unload:      cb           => this.onUnload(cb),
//               ready:       ()           => this.onReady(),
//           });
//       }
//
//       async onReady() {
//           await this.ble.subscribe('sensors', { macs: ['aa:bb:cc:dd:ee:ff'] }, packet => {
//               this.log.info(`${packet.address} rssi=${packet.rssi} data=${packet.manufacturerData?.toString('hex')}`);
//           });
//       }
//
//       // stateChange must reach ble.handleStateChange(): it watches the gateway's
//       // `alive` state and re-subscribes when the gateway restarts.
//
//       onMessage(obj) {
//           if (this.ble.handleMessage(obj)) return; // consumed a 'blePacket'
//           // ... your own commands
//       }
//
//       onUnload(cb) {
//           this.ble.destroy().finally(cb);
//       }
//   }
//
// GATT (connect / read / write / notify) through the gateway:
//
//   const conn = await this.ble.gattConnect('aa:bb:cc:dd:ee:ff', { mtu: 333 }); // mtu optional
//   try {
//       await conn.subscribe('fff1', data => this.log.info(`notify ${data.toString('hex')}`));
//       await conn.write('fff2', Buffer.from('0102', 'hex')); // without response: max. conn.mtu - 3 bytes
//       const value = await conn.read('2a19');
//       const desc = await conn.readDescriptor('fff1', '2901');
//   } finally {
//       await conn.disconnect();
//   }
//
// `handleMessage` must be called for every message: notifications arrive as
// 'gattNotify', unexpected link loss as 'gattDisconnected' (see onDisconnect).
// ---------------------------------------------------------------------------
Object.defineProperty(exports, "__esModule", { value: true });
exports.BleGatewayClient = exports.BleGattConnection = exports.BleGatewayRequestError = exports.BleGatewayTimeoutError = void 0;
function isObject(v) {
    return typeof v === 'object' && v !== null;
}
function isOptionalString(v) {
    return v === undefined || v === null || typeof v === 'string';
}
// Checks what decode() reads, so decode() can not throw. An empty id would make drop() unsubscribe everything.
function isRawPacket(m) {
    return (isObject(m) &&
        typeof m.subscriptionId === 'string' &&
        m.subscriptionId !== '' &&
        typeof m.address === 'string' &&
        isOptionalString(m.manufacturerData) &&
        (m.serviceData === undefined ||
            m.serviceData === null ||
            (Array.isArray(m.serviceData) &&
                m.serviceData.every(sd => isObject(sd) && typeof sd.uuid === 'string' && typeof sd.data === 'string'))));
}
function isGattNotify(m) {
    return (isObject(m) &&
        typeof m.connectionId === 'string' &&
        typeof m.characteristic === 'string' &&
        isOptionalString(m.service) &&
        isOptionalString(m.data));
}
function isGattDisconnected(m) {
    return isObject(m) && typeof m.connectionId === 'string' && isOptionalString(m.reason);
}
// Same canonical form as the gateway: "0000FFF1-0000-1000-8000-00805F9B34FB" → "fff1", "ff" → "00ff".
function normalizeUuid(u) {
    const s = (u || '').toLowerCase().replace(/[^0-9a-f]/g, '');
    if (s.length === 32 && s.startsWith('0000') && s.endsWith('00001000800000805f9b34fb')) {
        return s.slice(4, 8);
    }
    return s.length > 0 && s.length < 4 ? s.padStart(4, '0') : s;
}
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
// The gateway's bounded pairing/handover can take up to 120 s. Allow cleanup and message transport margin.
const BOND_REQUEST_TIMEOUT_MS = 150000;
const MAC_ADDRESS = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;
// Two operations of 5 s each on the gateway, plus the way.
const WRITE_AND_SUBSCRIBE_TIMEOUT_MS = 13000;
// The gateway may wait up to 15 s for the controller to power on before it answers a subscribe.
const SUBSCRIBE_TIMEOUT_MS = 20000;
// Delay after the gateway's `alive` turned true, so it can finish its start-up first.
const RESUBSCRIBE_DELAY_MS = 2000;
// Delay before a subscribe that got no answer is sent again.
const RETRY_DELAY_MS = 10000;
// A removed subscription the gateway still sends packets for is unsubscribed again at most this often.
const REPEAT_UNSUBSCRIBE_MS = 30000;
/** Rejection of `request()` when the gateway did not answer in time. */
class BleGatewayTimeoutError extends Error {
}
exports.BleGatewayTimeoutError = BleGatewayTimeoutError;
/** A gateway error carrying its original machine-readable API code. */
class BleGatewayRequestError extends Error {
    code;
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}
exports.BleGatewayRequestError = BleGatewayRequestError;
/** An open GATT connection held by the gateway on behalf of this adapter. */
class BleGattConnection {
    id;
    address;
    characteristics;
    /**
     * Negotiated ATT MTU of the link. A write without response carries at most
     * `mtu - 3` bytes. 23 if the gateway is older than 0.2.0 and did not report it.
     */
    mtu;
    /** Who connected: "local" (the gateway's own controller) or the id of a remote radio. */
    radio;
    client;
    notifyHandlers = new Map();
    disconnectHandlers = [];
    closed = false;
    // Internal: created by BleGatewayClient.gattConnect().
    constructor(client, id, address, characteristics, mtu = 23, radio = 'local') {
        this.client = client;
        this.radio = radio;
        this.id = id;
        this.address = address;
        this.characteristics = characteristics;
        this.mtu = mtu;
    }
    isOpen() {
        return !this.closed;
    }
    /** Find a characteristic by UUID (short or long form). */
    findCharacteristic(uuid) {
        const want = normalizeUuid(uuid);
        return this.characteristics.find(c => c.uuid === want);
    }
    /**
     * Enable notifications; `onData` receives every notified value. The third
     * argument is the service UUID or `{ service, passive }`.
     */
    async subscribe(characteristic, onData, options) {
        const opts = typeof options === 'string' ? { service: options } : options || {};
        this.notifyHandlers.set(this.key(characteristic, opts.service), onData);
        await this.client.request('gattSubscribe', {
            connectionId: this.id,
            characteristic,
            service: opts.service,
            ...(opts.passive ? { passive: true } : {}),
        });
    }
    async unsubscribe(characteristic, service) {
        this.notifyHandlers.delete(this.key(characteristic, service));
        await this.client.request('gattUnsubscribe', { connectionId: this.id, characteristic, service });
    }
    /** Write a value. `withoutResponse` = write command instead of write request. */
    async write(characteristic, data, withoutResponse = false, service) {
        await this.client.request('gattWrite', {
            connectionId: this.id,
            characteristic,
            service,
            data: data.toString('hex'),
            withoutResponse,
        });
    }
    /**
     * Write a value (write request) and, as soon as the device confirmed it, enable
     * notifications of another characteristic - in one step on the gateway, with no way
     * over the message bus in between (gateway 0.4.0). For handshakes whose answer comes
     * as a notification, such as Matter's BTP. `onData` is in place before anything is
     * sent, so it can be called before this resolves.
     */
    async writeAndSubscribe(characteristic, data, subscribeCharacteristic, onData, options = {}) {
        const key = this.key(subscribeCharacteristic, options.subscribeService);
        const previous = this.notifyHandlers.get(key);
        this.notifyHandlers.set(key, onData);
        try {
            await this.client.request('gattWriteAndSubscribe', {
                connectionId: this.id,
                characteristic,
                service: options.service,
                data: data.toString('hex'),
                withoutResponse: !!options.withoutResponse,
                subscribeCharacteristic,
                subscribeService: options.subscribeService,
            }, WRITE_AND_SUBSCRIBE_TIMEOUT_MS);
        }
        catch (e) {
            if (this.notifyHandlers.get(key) === onData) {
                if (previous) {
                    this.notifyHandlers.set(key, previous);
                }
                else {
                    this.notifyHandlers.delete(key);
                }
            }
            throw e;
        }
    }
    async read(characteristic, service) {
        const r = await this.client.request('gattRead', {
            connectionId: this.id,
            characteristic,
            service,
        });
        return Buffer.from(r?.data || '', 'hex');
    }
    /** UUIDs of the descriptors of a characteristic (gateway ≥ 0.2.0). */
    async descriptors(characteristic, service) {
        const r = await this.client.request('gattDescriptors', {
            connectionId: this.id,
            characteristic,
            service,
        });
        return r?.descriptors || [];
    }
    /** Read a descriptor, e.g. "2901" (gateway ≥ 0.2.0). */
    async readDescriptor(characteristic, descriptor, service) {
        const r = await this.client.request('gattReadDescriptor', {
            connectionId: this.id,
            characteristic,
            service,
            descriptor,
        });
        return Buffer.from(r?.data || '', 'hex');
    }
    /** Write a descriptor (gateway ≥ 0.2.0). */
    async writeDescriptor(characteristic, descriptor, data, service) {
        await this.client.request('gattWriteDescriptor', {
            connectionId: this.id,
            characteristic,
            service,
            descriptor,
            data: data.toString('hex'),
        });
    }
    /** Close the link. Safe to call twice or after the link dropped. */
    async disconnect() {
        if (this.closed) {
            return;
        }
        this.closed = true;
        this.client.forget(this.id);
        try {
            await this.client.request('gattDisconnect', { connectionId: this.id });
        }
        catch {
            // already gone on the gateway side
        }
    }
    /** Called when the link drops without disconnect() (device gone, gateway restarted, ...). */
    onDisconnect(cb) {
        this.disconnectHandlers.push(cb);
    }
    // Internal: called by BleGatewayClient.handleMessage().
    dispatchNotify(characteristic, service, data) {
        const uuid = normalizeUuid(characteristic);
        const handler = this.notifyHandlers.get(`${normalizeUuid(service)}/${uuid}`) || this.notifyHandlers.get(uuid);
        handler?.(data);
    }
    // Internal: called by BleGatewayClient.handleMessage().
    dispatchDisconnect(reason) {
        if (this.closed) {
            return;
        }
        this.closed = true;
        for (const cb of this.disconnectHandlers) {
            try {
                cb(reason);
            }
            catch {
                // ignore
            }
        }
    }
    key(characteristic, service) {
        const uuid = normalizeUuid(characteristic);
        return service ? `${normalizeUuid(service)}/${uuid}` : uuid;
    }
}
exports.BleGattConnection = BleGattConnection;
class BleGatewayClient {
    adapter;
    gateway;
    aliveId;
    onConnectionChange;
    entries = new Map();
    gattConnections = new Map();
    // subscription ids waiting to be (re)sent to the gateway
    pending = new Set();
    // removed subscription id -> when the gateway was last told to drop it (performance.now())
    droppedAt = new Map();
    // subscription id -> the newest subscribe request for it, so the answer to an older one is ignored
    latestSubscribe = new Map();
    subscribeRequests = 0;
    flushTimer;
    watching = null;
    aliveKnown = false;
    gatewayAlive = false;
    connected = false;
    destroyed = false;
    /**
     * @param adapter your adapter instance (`this`)
     * @param gatewayInstance gateway instance id, default "ble-gateway.0"
     * @param onConnectionChange optional, called with true once the gateway acknowledged a subscription
     *     and with false when the gateway stops or a subscription fails
     */
    constructor(adapter, gatewayInstance = 'ble-gateway.0', onConnectionChange) {
        this.adapter = adapter;
        this.gateway = gatewayInstance;
        this.aliveId = `system.adapter.${this.gateway}.alive`;
        this.onConnectionChange = onConnectionChange;
    }
    /** True while the gateway instance is running (its `alive` state is true). */
    isGatewayAlive() {
        return this.gatewayAlive;
    }
    /**
     * Watch the gateway without subscribing to anything (`handleStateChange()` keeps
     * `isGatewayAlive()` up to date from then on). Resolves with whether it is running.
     */
    async watch() {
        await this.ensureWatching();
        return this.gatewayAlive;
    }
    /**
     * Register (or replace) a subscription and start receiving packets.
     * If the gateway is not running, the subscription is sent as soon as it starts.
     * Re-subscribes automatically if the gateway restarts.
     */
    async subscribe(subscriptionId, filter, onPacket, minIntervalMs) {
        this.entries.set(subscriptionId, { filter, minIntervalMs, handler: onPacket });
        this.droppedAt.delete(subscriptionId);
        await this.ensureWatching();
        if (!this.gatewayAlive) {
            this.adapter.log.warn(`${this.gateway} is not running — subscription '${subscriptionId}' is sent when it starts`);
            return;
        }
        await this.sendSubscribe(subscriptionId);
    }
    /** Remove one subscription (or all when no id is given). */
    async unsubscribe(subscriptionId) {
        if (subscriptionId) {
            this.entries.delete(subscriptionId);
            this.pending.delete(subscriptionId);
        }
        else {
            this.entries.clear();
            this.pending.clear();
        }
        if (this.gatewayAlive) {
            await this.send('unsubscribe', subscriptionId ? { subscriptionId } : {});
        }
    }
    /**
     * Open a GATT connection to a device through the gateway. The device must
     * advertise within `discoverTimeoutMs`. Always call `disconnect()` when done.
     */
    async gattConnect(address, opts = {}) {
        // Watch the gateway, so its connections are reported as lost when it stops.
        await this.ensureWatching();
        if (!this.gatewayAlive) {
            throw new Error(`${this.gateway} is not running`);
        }
        const discoverTimeoutMs = opts.discoverTimeoutMs ?? 15000;
        const connectTimeoutMs = opts.connectTimeoutMs ?? 15000;
        const r = await this.request('gattConnect', {
            address: address.toLowerCase(),
            discoverTimeoutMs,
            connectTimeoutMs,
            ...(opts.mtu ? { mtu: opts.mtu } : {}),
            ...(opts.radio ? { radio: opts.radio } : {}),
            ...(opts.writeAndSubscribe ? { writeAndSubscribe: true } : {}),
        }, 
        // discovery + link + service discovery (10 s on the gateway) + margin
        discoverTimeoutMs + connectTimeoutMs + 15000);
        const conn = new BleGattConnection(this, r.connectionId, r.address, r.characteristics || [], r.mtu || 23, r.radio || 'local');
        this.gattConnections.set(conn.id, conn);
        return conn;
    }
    /** Query persistent bonding status without scanning or changing settings. Older gateways reject as unavailable. */
    async gattBondingStatus(address) {
        if (typeof address !== 'string' || !MAC_ADDRESS.test(address)) {
            throw new BleGatewayRequestError('Invalid Bluetooth address', 'INVALID_ADDRESS');
        }
        await this.requireBondingFeature('gattBondingStatus');
        this.assertBondingAvailable();
        const result = await this.request('gattBondingStatus', { address: address.toLowerCase() });
        if (!isObject(result) ||
            result.ok !== true ||
            typeof result.paired !== 'boolean' ||
            typeof result.bonded !== 'boolean') {
            throw new BleGatewayRequestError('Invalid or unavailable bonding status response', 'BONDING_UNAVAILABLE');
        }
        return { ok: true, paired: result.paired, bonded: result.bonded };
    }
    /**
     * Request persistent bonding of an exact, recently advertised local device.
     * Requires explicit confirmation by the caller. The gateway independently verifies authorization,
     * recent local discovery evidence, controller availability and the persistent bond. A timeout does
     * not establish success; this method never retries a state-changing request automatically.
     *
     * @param address The exact advertised Bluetooth address.
     * @param options Explicit confirmation and optional scoped pairing permissions.
     */
    async gattBond(address, options) {
        // Snapshot the scoped confirmation before asynchronous capability negotiation.
        const { confirm, name, allowTemporaryPairable } = options ?? {};
        if (typeof address !== 'string' ||
            !MAC_ADDRESS.test(address) ||
            confirm !== true ||
            (name !== undefined && (typeof name !== 'string' || !name))) {
            throw new BleGatewayRequestError('Exact Bluetooth address and explicit confirmation required', 'BONDING_NOT_AUTHORIZED');
        }
        const payload = {
            address: address.toLowerCase(),
            confirm: true,
            ...(name !== undefined ? { name } : {}),
            ...(allowTemporaryPairable === true ? { allowTemporaryPairable: true } : {}),
        };
        await this.requireBondingFeature('gattBonding');
        this.assertBondingAvailable();
        const result = await this.request('gattBond', payload, BOND_REQUEST_TIMEOUT_MS);
        if (!isObject(result) ||
            result.ok !== true ||
            result.paired !== true ||
            result.bonded !== true ||
            typeof result.newlyBonded !== 'boolean') {
            throw new BleGatewayRequestError('Persistent bond was not verified', 'BONDING_FAILED');
        }
        return { ok: true, paired: true, bonded: true, newlyBonded: result.newlyBonded };
    }
    assertBondingAvailable() {
        if (!this.gatewayAlive || this.destroyed) {
            throw new BleGatewayRequestError(`${this.gateway} is not running`, 'BONDING_UNAVAILABLE');
        }
    }
    /** Check only the new bonding API capabilities, never the existing GATT methods. */
    async requireBondingFeature(feature) {
        if (this.destroyed) {
            throw new BleGatewayRequestError('BLE gateway client is closed', 'BONDING_UNAVAILABLE');
        }
        await this.ensureWatching();
        this.assertBondingAvailable();
        const status = await this.request('getStatus', {});
        if (this.destroyed ||
            !this.gatewayAlive ||
            !isObject(status) ||
            !Array.isArray(status.features) ||
            !status.features.includes(feature)) {
            throw new BleGatewayRequestError(`${this.gateway} does not offer ${feature}`, 'BONDING_UNAVAILABLE');
        }
    }
    /**
     * Send a command to the gateway and wait for its answer. Rejects if the
     * gateway answers `{ error }` or does not answer within `timeoutMs`.
     */
    request(command, message, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const onTimeout = () => {
                if (!settled) {
                    settled = true;
                    reject(new BleGatewayTimeoutError(`${this.gateway} did not answer ${command} within ${timeoutMs} ms`));
                }
            };
            // destroy() mostly runs in "unload", where an adapter sets no timers any more. The timeout of
            // sendTo below ends the request then.
            const timer = this.destroyed ? undefined : this.adapter.setTimeout(onTimeout, timeoutMs);
            this.adapter.sendTo(this.gateway, command, message, (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                this.adapter.clearTimeout(timer);
                const r = res;
                if (res instanceof Error) {
                    reject(res);
                }
                else if (r && typeof r === 'object' && r.error) {
                    const message = typeof r.error === 'string' ? r.error : JSON.stringify(r.error);
                    reject(typeof r.code === 'string'
                        ? new BleGatewayRequestError(message, r.code)
                        : new Error(message));
                }
                else {
                    resolve(res);
                }
            }, { timeout: timeoutMs + 1000 });
        });
    }
    // Internal: a connection closed itself.
    forget(connectionId) {
        this.gattConnections.delete(connectionId);
    }
    /** Call from your adapter's `message` handler. Returns true if the message was for this helper. */
    handleMessage(obj) {
        if (!obj) {
            return false;
        }
        switch (obj.command) {
            case 'blePacket': {
                const raw = obj.message;
                if (!isRawPacket(raw)) {
                    this.logInvalid(obj);
                    return true;
                }
                const entry = this.entries.get(raw.subscriptionId);
                if (entry) {
                    entry.handler(this.decode(raw));
                }
                else if (this.gatewayAlive && !this.destroyed && !this.droppedRecently(raw.subscriptionId)) {
                    // The gateway sends packets for a subscription this client no longer has
                    void this.drop(raw.subscriptionId);
                }
                return true; // ours by command, even without a live handler
            }
            case 'gattNotify': {
                const m = obj.message;
                if (!isGattNotify(m)) {
                    this.logInvalid(obj);
                    return true;
                }
                this.gattConnections
                    .get(m.connectionId)
                    ?.dispatchNotify(m.characteristic, m.service || '', Buffer.from(m.data || '', 'hex'));
                return true;
            }
            case 'gattDisconnected': {
                const m = obj.message;
                if (!isGattDisconnected(m)) {
                    this.logInvalid(obj);
                    return true;
                }
                const conn = this.gattConnections.get(m.connectionId);
                if (conn) {
                    this.gattConnections.delete(conn.id);
                    conn.dispatchDisconnect(m.reason || 'unknown');
                }
                return true;
            }
            default:
                return false;
        }
    }
    /**
     * Call from your adapter's `stateChange` handler. Watches the gateway's `alive` state:
     * the gateway forgets all subscriptions and GATT connections when it restarts, so
     * subscriptions are sent again as soon as it is back and open connections are
     * reported via `onDisconnect`.
     */
    handleStateChange(id, state) {
        if (id !== this.aliveId || !this.aliveKnown || this.destroyed) {
            return;
        }
        // `alive` is refreshed periodically (true → true) and deleted (null) when it expires after a crash.
        const alive = !!state?.val;
        if (alive === this.gatewayAlive) {
            return;
        }
        this.gatewayAlive = alive;
        if (alive) {
            if (this.entries.size) {
                this.adapter.log.info(`${this.gateway} started — re-subscribing`);
                this.clearFlushTimer();
                this.queueSubscribe(this.entries.keys(), RESUBSCRIBE_DELAY_MS);
            }
        }
        else {
            this.adapter.log.warn(`${this.gateway} stopped — waiting for it to come back`);
            this.clearFlushTimer();
            this.pending.clear();
            this.setConnected(false);
            const conns = [...this.gattConnections.values()];
            this.gattConnections.clear();
            for (const conn of conns) {
                conn.dispatchDisconnect('gateway stopped');
            }
        }
    }
    /** Unsubscribe everything, close all GATT connections and stop watching the gateway. Call from onUnload. */
    async destroy() {
        this.destroyed = true;
        this.clearFlushTimer();
        this.pending.clear();
        // An "unsubscribe all" makes the gateway close our GATT connections too.
        if (this.gatewayAlive || !this.aliveKnown) {
            await this.send('unsubscribe', {});
        }
        for (const conn of this.gattConnections.values()) {
            conn.dispatchDisconnect('client destroyed');
        }
        this.gattConnections.clear();
        this.entries.clear();
        if (this.watching) {
            this.watching = null;
            try {
                await this.adapter.unsubscribeForeignStatesAsync(this.aliveId);
            }
            catch {
                // ignore
            }
        }
    }
    // --- internals ---------------------------------------------------------
    ensureWatching() {
        this.watching ||= (async () => {
            try {
                await this.adapter.subscribeForeignStatesAsync(this.aliveId);
                const st = await this.adapter.getForeignStateAsync(this.aliveId);
                this.gatewayAlive = !!st?.val;
            }
            catch (e) {
                // Unknown state: try anyway, a missing gateway shows up as a timeout.
                this.adapter.log.debug(`${this.gateway} watch failed: ${e.message}`);
                this.gatewayAlive = true;
            }
            this.aliveKnown = true;
        })();
        return this.watching;
    }
    setConnected(connected) {
        if (connected !== this.connected) {
            this.connected = connected;
            this.onConnectionChange?.(connected);
        }
    }
    clearFlushTimer() {
        if (this.flushTimer) {
            this.adapter.clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
    }
    /** Send the given subscriptions after `delayMs` (joins an already scheduled send). */
    queueSubscribe(ids, delayMs) {
        for (const id of ids) {
            this.pending.add(id);
        }
        if (this.flushTimer || this.destroyed) {
            return;
        }
        this.flushTimer = this.adapter.setTimeout(() => {
            this.flushTimer = undefined;
            if (!this.gatewayAlive || this.destroyed) {
                return;
            }
            const ids = [...this.pending];
            this.pending.clear();
            for (const id of ids) {
                void this.sendSubscribe(id);
            }
        }, delayMs);
    }
    async sendSubscribe(subscriptionId) {
        const entry = this.entries.get(subscriptionId);
        if (!entry) {
            return;
        }
        const request = ++this.subscribeRequests;
        this.latestSubscribe.set(subscriptionId, request);
        let error = null;
        try {
            await this.request('subscribe', { subscriptionId, filter: entry.filter, minIntervalMs: entry.minIntervalMs }, SUBSCRIBE_TIMEOUT_MS);
        }
        catch (e) {
            error = e;
        }
        const newest = this.latestSubscribe.get(subscriptionId) === request;
        if (newest) {
            this.latestSubscribe.delete(subscriptionId);
        }
        if (this.destroyed || this.entries.get(subscriptionId) !== entry) {
            // The gateway may register a subscription after the unsubscribe for it arrived
            if (!error && !this.destroyed && !this.entries.has(subscriptionId) && this.gatewayAlive) {
                await this.drop(subscriptionId);
            }
            return; // unsubscribed or replaced meanwhile
        }
        if (!newest) {
            return; // a newer subscribe for this id reports for both
        }
        if (!error) {
            this.setConnected(true);
            return;
        }
        this.setConnected(false);
        if (!this.gatewayAlive) {
            return; // the gateway stopped meanwhile — sent again when it is back
        }
        if (error instanceof BleGatewayTimeoutError) {
            // The gateway may still be starting up — try again.
            this.adapter.log.warn(`${this.gateway} did not answer subscribe '${subscriptionId}' — retrying`);
            this.queueSubscribe([subscriptionId], RETRY_DELAY_MS);
        }
        else {
            this.adapter.log.warn(`${this.gateway} subscribe '${subscriptionId}' failed: ${error.message}`);
        }
    }
    /** Tells the gateway to drop a subscription this client removed. */
    async drop(subscriptionId) {
        const now = performance.now();
        for (const [id, at] of this.droppedAt) {
            if (now - at < REPEAT_UNSUBSCRIBE_MS) {
                break; // in order of time
            }
            this.droppedAt.delete(id);
        }
        this.droppedAt.delete(subscriptionId);
        this.droppedAt.set(subscriptionId, now);
        await this.send('unsubscribe', { subscriptionId });
    }
    droppedRecently(subscriptionId) {
        const at = this.droppedAt.get(subscriptionId);
        return at !== undefined && performance.now() - at < REPEAT_UNSUBSCRIBE_MS;
    }
    logInvalid(obj) {
        this.adapter.log.debug(`${this.gateway} sent an invalid ${obj.command}: ${JSON.stringify(obj.message)}`);
    }
    // Fire a command and wait for the answer, but never hang (gateway may be down).
    async send(command, message) {
        try {
            await this.request(command, message, 5000);
        }
        catch (e) {
            this.adapter.log.debug(`${this.gateway} ${command}: ${e.message}`);
        }
    }
    decode(raw) {
        const out = {
            subscriptionId: raw.subscriptionId,
            address: raw.address,
            addressType: raw.addressType,
            rssi: raw.rssi,
            ts: raw.ts,
            radio: raw.radio,
            connectable: raw.connectable,
            localName: raw.localName,
            txPowerLevel: raw.txPowerLevel,
            serviceUuids: raw.serviceUuids,
        };
        if (raw.manufacturerData) {
            out.manufacturerData = Buffer.from(raw.manufacturerData, 'hex');
        }
        if (raw.receivers) {
            out.receivers = raw.receivers;
        }
        if (raw.serviceData) {
            out.serviceData = raw.serviceData.map(sd => ({ uuid: sd.uuid, data: Buffer.from(sd.data, 'hex') }));
        }
        return out;
    }
}
exports.BleGatewayClient = BleGatewayClient;
//# sourceMappingURL=ble-gateway-client.js.map
"use strict";
// GATT proxy: lets other adapters use GATT connections (connect, read, write,
// notify) on the controller owned by the gateway, via messages.
//
// Every connection belongs to the instance that opened it ("owner"); only the
// owner may use it, and all its connections are closed when it dies. Connects
// run one at a time, and the gateway pauses the scan for them itself: noble's
// connect() stops a running scan and never restarts it.
//
// The pause covers a whole session, not each connect: it starts before the
// first connect and ends 1.5 s after the last connection closed (or after at
// most 15 s, so long-lived connections do not starve the subscribers). Cheap
// USB controllers (e.g. Realtek RTL8761B) crash and re-enumerate when the scan
// is toggled around every connect while advertisements flood in; one pause
// per session plus a short settle time before connecting is much gentler.
Object.defineProperty(exports, "__esModule", { value: true });
exports.GattProxy = void 0;
const uuid_1 = require("./uuid");
const noble_hci_patch_1 = require("./noble-hci-patch");
const DEFAULT_DISCOVER_TIMEOUT_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const SERVICES_TIMEOUT_MS = 10000;
const OP_TIMEOUT_MS = 5000;
const DISCONNECT_TIMEOUT_MS = 5000;
const ATT_OP_EXECUTE_WRITE_REQ = 0x18;
const DEFAULT_SCAN_PAUSE = { settleMs: 300, releaseDelayMs: 1500, maxHoldMs: 15000 };
function clampMs(value, def, max) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
}
/** Requested ATT MTU, or undefined for noble's default (256). */
function requestedMtu(value) {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const n = typeof value === 'number' ? Math.floor(value) : typeof value === 'string' ? parseInt(value, 10) : NaN;
    if (!Number.isFinite(n)) {
        throw new Error(`Invalid mtu ${JSON.stringify(value)}`);
    }
    return Math.min(Math.max(n, noble_hci_patch_1.ATT_DEFAULT_MTU), noble_hci_patch_1.ATT_MAX_MTU);
}
/**
 * True if only a new link can get the requested MTU: the link has less, and
 * not because of the device, which accepted all that noble asked for.
 */
function needsNewLink(peripheral, requested) {
    if (requested === undefined) {
        return false;
    }
    const negotiated = linkMtu(peripheral);
    const asked = Number((0, noble_hci_patch_1.getHciGatt)(peripheral)?._desired_mtu);
    return negotiated < requested && !(negotiated < asked);
}
/** ATT MTU noble uses for the link of a connected peripheral. */
function linkMtu(peripheral) {
    const n = Number((0, noble_hci_patch_1.getHciGatt)(peripheral)?._mtu ?? peripheral?.mtu);
    return Number.isFinite(n) && n >= noble_hci_patch_1.ATT_DEFAULT_MTU ? n : noble_hci_patch_1.ATT_DEFAULT_MTU;
}
/** Attribute handles of a characteristic (value, CCCD, other descriptors), if noble exposes them. */
function handleRange(gatt, ch) {
    const info = gatt?._characteristics?.[ch?._serviceUuid]?.[ch?.uuid];
    const start = Number(info?.startHandle ?? info?.valueHandle);
    if (!Number.isFinite(start)) {
        return null;
    }
    const end = Number(info?.endHandle);
    return { start, end: Number.isFinite(end) && end >= start ? end : 0xffff };
}
class GattProxy {
    host;
    connections = new Map();
    connectLock = Promise.resolve();
    // Addresses with a connect in flight, so two connects to one device cannot race.
    connecting = new Set();
    counter = 0;
    timing;
    // Scan pause for the current GATT session.
    holding = false;
    holdSince = 0;
    releaseTimer;
    constructor(host, timing = {}) {
        this.host = host;
        this.counter = host.connectionIdOffset ?? 0;
        this.timing = { ...DEFAULT_SCAN_PAUSE, ...timing };
    }
    /** True while the proxy keeps the scan paused. */
    isHoldingScan() {
        return this.holding;
    }
    get size() {
        return this.connections.size;
    }
    hasOwner(owner) {
        for (const c of this.connections.values()) {
            if (c.owner === owner) {
                return true;
            }
        }
        return false;
    }
    list() {
        return [...this.connections.values()].map(c => ({
            connectionId: c.id,
            owner: c.owner,
            address: c.address,
            since: c.since,
        }));
    }
    async connect(owner, payload) {
        const address = String(payload?.address || '')
            .trim()
            .toLowerCase();
        if (!/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(address)) {
            throw new Error(`Invalid address "${String(payload?.address)}"`);
        }
        const discoverMs = clampMs(payload.discoverTimeoutMs, DEFAULT_DISCOVER_TIMEOUT_MS, 60000);
        const connectMs = clampMs(payload.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, 60000);
        const mtu = requestedMtu(payload.mtu);
        if (this.connecting.has(address)) {
            throw new Error(`A connect to ${address} is already in progress`);
        }
        this.connecting.add(address);
        // A later default request must never inherit an expired explicit intent,
        // even while this new request is still waiting for discovery.
        if (mtu === undefined) {
            this.host.clearRequestedMtu?.(address);
        }
        try {
            for (const c of [...this.connections.values()]) {
                if (c.address !== address) {
                    continue;
                }
                if (c.owner !== owner) {
                    throw new Error(`${address} is already connected by ${c.owner}`);
                }
                // Same owner, stale connection (e.g. a lost disconnect) — replace it.
                this.host.log.debug(`gatt: ${owner} reconnects ${address}, closing ${c.id} first`);
                await this.close(c, true);
            }
            const found = this.host.findPeripheral(address, discoverMs);
            // Not in the cache: the device is searched by scanning, so a pause
            // held for a previous connect must end now.
            const quick = await Promise.race([
                found.then(() => true, () => true),
                this.host.timers.delay(100).then(() => false),
            ]);
            if (!quick) {
                this.releaseScanNow();
            }
            const peripheral = await found;
            // One connect at a time, with the scan paused (see the header).
            const run = async () => {
                await this.holdScan();
                try {
                    return await this.doConnect(owner, address, peripheral, connectMs, mtu);
                }
                finally {
                    this.releaseScanSoon();
                }
            };
            const result = this.connectLock.then(run, run);
            this.connectLock = result.catch(() => undefined);
            return await result;
        }
        finally {
            this.connecting.delete(address);
        }
    }
    async openLink(owner, address, peripheral, connectMs, mtu) {
        this.host.log.debug(`gatt: ${owner} connecting ${address}${mtu ? ` (MTU ${mtu})` : ''}...`);
        const settleMtu = this.host.rememberRequestedMtu?.(address, mtu, connectMs);
        try {
            await this.withTimeout(
            // noble requests the MTU right after the link is up (default 256)
            Promise.resolve(peripheral.connectAsync(mtu ? { mtu } : undefined)), connectMs, `Connect timeout for ${address}`, () => peripheral.cancelConnect?.());
            settleMtu?.(true);
        }
        catch (e) {
            // A failed native connect can still yield a late successful
            // completion. Keep its explicit intent briefly, scoped to this address.
            settleMtu?.(false);
            throw e;
        }
    }
    /** Service discovery of an open link; closes the link if it fails. */
    async discover(address, peripheral) {
        try {
            const discovered = await this.withTimeout(Promise.resolve(peripheral.discoverAllServicesAndCharacteristicsAsync()), SERVICES_TIMEOUT_MS, `Service discovery timeout for ${address}`);
            return discovered ?? {};
        }
        catch (e) {
            await this.withTimeout(Promise.resolve(peripheral.disconnectAsync()), DISCONNECT_TIMEOUT_MS, 'disconnect timeout').catch(() => undefined);
            throw e;
        }
    }
    async doConnect(owner, address, peripheral, connectMs, mtu) {
        let discovered;
        if (peripheral.state === 'connected') {
            // No connection of ours uses this address (connect() checked that),
            // yet noble holds a link: the controller reported an earlier
            // connect as failed (e.g. HCI 0x02) and completed it a moment
            // later, and noble adopted it. Use that link — connecting again
            // would only fail with "Peripheral already connected".
            this.host.clearRequestedMtu?.(address);
            this.host.log.debug(`gatt: ${owner} takes over the open link to ${address}`);
            // Its MTU is negotiated once and cannot change. If noble asked for
            // less than the owner wants, replace the link, once. The exchange
            // can still be running; it is done after the service discovery.
            if (!needsNewLink(peripheral, mtu)) {
                discovered = await this.discover(address, peripheral);
            }
            if (needsNewLink(peripheral, mtu)) {
                discovered = undefined;
                this.host.log.debug(`gatt: the open link to ${address} has MTU ${linkMtu(peripheral)} instead of ${mtu}, connecting again`);
                await this.withTimeout(Promise.resolve(peripheral.disconnectAsync()), DISCONNECT_TIMEOUT_MS, `Disconnect timeout for ${address}`);
            }
        }
        if (!discovered) {
            await this.openLink(owner, address, peripheral, connectMs, mtu);
            discovered = await this.discover(address, peripheral);
        }
        const id = `gatt${++this.counter}`;
        const characteristics = [];
        const chars = new Map();
        for (const ch of discovered.characteristics || []) {
            const uuid = (0, uuid_1.normalizeUuid)(String(ch.uuid));
            const serviceUuid = (0, uuid_1.normalizeUuid)(String(ch._serviceUuid || ''));
            characteristics.push({
                serviceUuid,
                uuid,
                properties: Array.isArray(ch.properties) ? ch.properties : [],
            });
            chars.set(`${serviceUuid}/${uuid}`, ch);
            if (!chars.has(uuid)) {
                chars.set(uuid, ch);
            }
        }
        // The MTU exchange was queued before the service discovery, so it is done.
        const linkMtuValue = linkMtu(peripheral);
        const conn = {
            id,
            owner,
            address,
            peripheral,
            characteristics,
            chars,
            listeners: new Map(),
            passive: new Set(),
            descriptors: new Map(),
            mtu: linkMtuValue,
            onDisconnect: (reason) => this.handleLinkLoss(conn, reason),
            ops: Promise.resolve(),
            closed: false,
            since: Date.now(),
        };
        peripheral.once('disconnect', conn.onDisconnect);
        this.connections.set(id, conn);
        this.host.onChange();
        this.host.log.debug(`gatt: ${owner} connected ${address} as ${id} (${characteristics.length} characteristics, MTU ${linkMtuValue})`);
        return { connectionId: id, address, characteristics, mtu: linkMtuValue };
    }
    subscribe(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => {
            if (p.passive) {
                // Only listen: some devices notify without a CCCD to write.
                this.addNotifyListener(conn, ch, key);
                conn.passive.add(key);
                return;
            }
            conn.passive.delete(key);
            this.addNotifyListener(conn, ch, key);
            // Writes the CCCD; without one the device answers with an error.
            await this.withTimeout(Promise.resolve(ch.subscribeAsync()), OP_TIMEOUT_MS, `Subscribe timeout on ${key}`);
        });
    }
    unsubscribe(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => {
            this.removeNotifyListener(conn, ch, key);
            if (conn.passive.delete(key)) {
                return; // no CCCD was written
            }
            await this.withTimeout(Promise.resolve(ch.unsubscribeAsync()), OP_TIMEOUT_MS, `Unsubscribe timeout on ${key}`);
        });
    }
    write(owner, p) {
        const hex = String(p?.data ?? '');
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
            return Promise.reject(new Error('data must be a HEX string'));
        }
        const data = Buffer.from(hex, 'hex');
        return this.op(owner, p, (conn, ch, key) => this.writeValue(conn, ch, key, data, !!p.withoutResponse));
    }
    /**
     * Write to one characteristic and, as soon as the device confirmed the write,
     * subscribe to another one. It is one step of the connection's op chain, so
     * neither another operation nor the message bus gets in between: the device
     * answers a handshake request (Matter BTP: C1) by an indication (C2) that must
     * not find the subscription missing.
     */
    writeAndSubscribe(owner, p) {
        const hex = String(p?.data ?? '');
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
            return Promise.reject(new Error('data must be a HEX string'));
        }
        const data = Buffer.from(hex, 'hex');
        let conn;
        let target;
        let source;
        try {
            conn = this.getConn(owner, p?.connectionId);
            // Both are checked before anything is written.
            target = this.findChar(conn, p.characteristic, p.service);
            if (!p.subscribeCharacteristic) {
                throw new Error('subscribeCharacteristic is required');
            }
            source = this.findChar(conn, p.subscribeCharacteristic, p.subscribeService);
        }
        catch (e) {
            return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
        return this.enqueue(conn, async () => {
            const known = conn.listeners.has(source.key);
            // Listen before the write: noble drops a value nobody listens to.
            this.addNotifyListener(conn, source.ch, source.key);
            try {
                await this.withAttErrors(conn, target.ch, target.key, () => this.writeValue(conn, target.ch, target.key, data, !!p.withoutResponse));
                await this.withAttErrors(conn, source.ch, source.key, () => this.withTimeout(Promise.resolve(source.ch.subscribeAsync()), OP_TIMEOUT_MS, `Subscribe timeout on ${source.key}`));
                conn.passive.delete(source.key);
            }
            catch (e) {
                if (!known) {
                    this.removeNotifyListener(conn, source.ch, source.key);
                }
                throw e;
            }
        });
    }
    read(owner, p) {
        return this.op(owner, p, async (_conn, ch, key) => {
            const data = await this.withTimeout(Promise.resolve(ch.readAsync()), OP_TIMEOUT_MS, `Read timeout on ${key}`);
            return Buffer.isBuffer(data) ? data.toString('hex') : '';
        });
    }
    /** UUIDs of the descriptors of a characteristic. */
    descriptors(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => [...(await this.discoverDescriptors(conn, ch, key)).keys()]);
    }
    readDescriptor(owner, p) {
        return this.op(owner, p, async (conn, ch, key) => {
            const d = await this.findDescriptor(conn, ch, key, p.descriptor);
            const data = await this.withTimeout(Promise.resolve(d.readValueAsync()), OP_TIMEOUT_MS, `Read timeout on descriptor ${(0, uuid_1.normalizeUuid)(p.descriptor)} of ${key}`);
            return Buffer.isBuffer(data) ? data.toString('hex') : '';
        });
    }
    writeDescriptor(owner, p) {
        const hex = String(p?.data ?? '');
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) {
            return Promise.reject(new Error('data must be a HEX string'));
        }
        return this.op(owner, p, async (conn, ch, key) => {
            const d = await this.findDescriptor(conn, ch, key, p.descriptor);
            await this.withTimeout(Promise.resolve(d.writeValueAsync(Buffer.from(hex, 'hex'))), OP_TIMEOUT_MS, `Write timeout on descriptor ${(0, uuid_1.normalizeUuid)(p.descriptor)} of ${key}`);
        });
    }
    async disconnect(owner, connectionId) {
        const conn = this.getConn(owner, connectionId);
        await this.close(conn, true);
    }
    /** Close every connection of an instance (it died or unsubscribed everything). */
    async dropOwner(owner) {
        const mine = [...this.connections.values()].filter(c => c.owner === owner);
        for (const c of mine) {
            await this.close(c, true);
        }
        return mine.length;
    }
    async disconnectAll() {
        await Promise.all([...this.connections.values()].map(c => this.close(c, true)));
        this.releaseScanNow();
    }
    // --- internals ---------------------------------------------------------
    withTimeout(p, ms, msg, onTimeout) {
        const timers = this.host.timers;
        return new Promise((resolve, reject) => {
            const t = timers.setTimeout(() => {
                try {
                    onTimeout?.();
                }
                catch {
                    // ignore
                }
                reject(new Error(msg));
            }, ms);
            p.then(v => {
                timers.clearTimeout(t);
                resolve(v);
            }, e => {
                timers.clearTimeout(t);
                reject(e instanceof Error ? e : new Error(String(e)));
            });
        });
    }
    // Pause the scan for GATT work, or extend the running pause.
    async holdScan() {
        if (this.releaseTimer) {
            this.host.timers.clearTimeout(this.releaseTimer);
            this.releaseTimer = undefined;
        }
        if (this.holding) {
            return;
        }
        this.holding = true;
        this.holdSince = Date.now();
        await this.host.suspendScan();
        // Let the controller drain queued advertising reports before connecting.
        await this.host.timers.delay(this.timing.settleMs);
    }
    releaseScanNow() {
        if (!this.holding) {
            return;
        }
        if (this.releaseTimer) {
            this.host.timers.clearTimeout(this.releaseTimer);
            this.releaseTimer = undefined;
        }
        this.holding = false;
        void this.host.resumeScan().catch(e => this.host.log.debug(`gatt: resume scan: ${e}`));
    }
    // End the pause once no connection is open any more (after a short delay,
    // so back-to-back connects share one pause), or when it lasted too long.
    releaseScanSoon() {
        if (!this.holding) {
            return;
        }
        if (this.releaseTimer) {
            this.host.timers.clearTimeout(this.releaseTimer);
            this.releaseTimer = undefined;
        }
        const held = Date.now() - this.holdSince;
        const delay = this.connections.size
            ? Math.max(0, this.timing.maxHoldMs - held)
            : Math.max(this.timing.releaseDelayMs, 0);
        this.releaseTimer = this.host.timers.setTimeout(() => {
            this.releaseTimer = undefined;
            this.releaseScanNow();
        }, delay);
    }
    getConn(owner, connectionId) {
        const conn = this.connections.get(String(connectionId || ''));
        if (!conn || conn.closed) {
            throw new Error(`Unknown or closed connection "${String(connectionId)}"`);
        }
        if (conn.owner !== owner) {
            throw new Error(`Connection ${conn.id} belongs to ${conn.owner}`);
        }
        return conn;
    }
    // Forward the notifications of a characteristic to the owner (once per characteristic).
    addNotifyListener(conn, ch, key) {
        if (conn.listeners.has(key)) {
            return;
        }
        const listener = (data, isNotification) => {
            // 'data' also fires for read responses — only forward notifications.
            if (!isNotification || conn.closed) {
                return;
            }
            this.host.send(conn.owner, 'gattNotify', {
                connectionId: conn.id,
                service: (0, uuid_1.normalizeUuid)(String(ch._serviceUuid || '')),
                characteristic: (0, uuid_1.normalizeUuid)(String(ch.uuid)),
                data: Buffer.isBuffer(data) ? data.toString('hex') : '',
            });
        };
        ch.on('data', listener);
        conn.listeners.set(key, listener);
    }
    removeNotifyListener(conn, ch, key) {
        const listener = conn.listeners.get(key);
        if (listener) {
            ch.removeListener('data', listener);
            conn.listeners.delete(key);
        }
    }
    async writeValue(conn, ch, key, data, withoutResponse) {
        const max = conn.mtu - 3;
        let timeoutMs = OP_TIMEOUT_MS;
        if (data.length > max) {
            if (withoutResponse) {
                // noble would send it as one oversized packet, which the
                // controller or the device drops or truncates.
                throw new Error(`${data.length} bytes do not fit into a write without response on ${key} (MTU ${conn.mtu}: max. ${max} bytes)`);
            }
            // A long write: one prepare-write round trip per part.
            timeoutMs += Math.ceil(data.length / (conn.mtu - 5)) * 200;
        }
        await this.withTimeout(Promise.resolve(ch.writeAsync(data, withoutResponse)), timeoutMs, `Write timeout on ${key}`);
    }
    // Discover the descriptors of a characteristic once per connection.
    async discoverDescriptors(conn, ch, key) {
        let map = conn.descriptors.get(key);
        if (!map) {
            const list = await this.withTimeout(Promise.resolve(ch.discoverDescriptorsAsync()), OP_TIMEOUT_MS, `Descriptor discovery timeout on ${key}`);
            map = new Map();
            for (const d of list || []) {
                map.set((0, uuid_1.normalizeUuid)(String(d.uuid)), d);
            }
            conn.descriptors.set(key, map);
        }
        return map;
    }
    async findDescriptor(conn, ch, key, descriptor) {
        const uuid = (0, uuid_1.normalizeUuid)(String(descriptor || ''));
        if (!uuid) {
            throw new Error('descriptor is required');
        }
        const d = (await this.discoverDescriptors(conn, ch, key)).get(uuid);
        if (!d) {
            throw new Error(`Descriptor ${uuid} not found on ${key} of ${conn.address}`);
        }
        return d;
    }
    // Run an operation; an ATT error response of the device for this
    // characteristic fails it at once (otherwise noble only lets it time out).
    withAttErrors(conn, ch, key, fn) {
        const gatt = (0, noble_hci_patch_1.getHciGatt)(conn.peripheral);
        if (!gatt) {
            return fn();
        }
        const range = handleRange(gatt, ch);
        return new Promise((resolve, reject) => {
            let settled = false;
            let pendingSecurity;
            const ours = (info) => !range ||
                (info.handle >= range.start && info.handle <= range.end) ||
                // an execute write may name no handle
                info.requestOpcode === ATT_OP_EXECUTE_WRITE_REQ;
            const cleanup = (registered) => {
                for (const [event, listener] of Object.entries(registered)) {
                    gatt.removeListener(event, listener);
                }
            };
            const listeners = {
                attError: (_address, info) => {
                    if (!ours(info) || settled) {
                        return;
                    }
                    settled = true;
                    cleanup(listeners);
                    reject(new Error(`${(0, noble_hci_patch_1.attErrorText)(info.code)} on ${key}`));
                },
                attSecurityRequired: (_address, info) => {
                    if (!settled && ours(info)) {
                        pendingSecurity = info;
                    }
                },
                attSecurityResolved: (_address, info) => {
                    if (pendingSecurity === info) {
                        pendingSecurity = undefined;
                    }
                },
            };
            for (const [event, listener] of Object.entries(listeners)) {
                gatt.on(event, listener);
            }
            const onFailure = (e) => {
                if (!settled) {
                    settled = true;
                    cleanup(listeners);
                    const cause = e instanceof Error ? e : new Error(String(e));
                    reject(pendingSecurity
                        ? new Error(`${(0, noble_hci_patch_1.attErrorText)(pendingSecurity.code)} on ${key}`, { cause })
                        : cause);
                }
            };
            try {
                fn().then(value => {
                    if (!settled) {
                        settled = true;
                        cleanup(listeners);
                        resolve(value);
                    }
                }, onFailure);
            }
            catch (e) {
                onFailure(e);
            }
        });
    }
    op(owner, p, fn) {
        let conn;
        let ref;
        try {
            conn = this.getConn(owner, p?.connectionId);
            ref = this.findChar(conn, p.characteristic, p.service);
        }
        catch (e) {
            return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
        const { ch, key } = ref;
        return this.enqueue(conn, () => this.withAttErrors(conn, ch, key, () => fn(conn, ch, key)));
    }
    findChar(conn, characteristic, service) {
        const uuid = (0, uuid_1.normalizeUuid)(String(characteristic || ''));
        const key = service ? `${(0, uuid_1.normalizeUuid)(service)}/${uuid}` : uuid;
        const ch = conn.chars.get(key);
        if (!ch) {
            throw new Error(`Characteristic ${key} not found on ${conn.address}`);
        }
        return { ch, key };
    }
    // Run a step after everything queued on the connection before it.
    enqueue(conn, step) {
        const run = () => conn.closed ? Promise.reject(new Error(`Connection ${conn.id} was closed`)) : step();
        const result = conn.ops.then(run, run);
        conn.ops = result.catch(() => undefined);
        return result;
    }
    // The link dropped without the owner asking for it.
    handleLinkLoss(conn, reason) {
        if (conn.closed) {
            return;
        }
        this.cleanup(conn);
        this.releaseScanSoon();
        const text = typeof reason === 'string' || typeof reason === 'number' ? String(reason) : JSON.stringify(reason ?? null);
        this.host.log.debug(`gatt: ${conn.address} (${conn.id}) disconnected: ${text}`);
        this.host.send(conn.owner, 'gattDisconnected', {
            connectionId: conn.id,
            address: conn.address,
            reason: text,
        });
    }
    async close(conn, disconnectLink) {
        if (conn.closed) {
            return;
        }
        this.cleanup(conn);
        if (disconnectLink) {
            await this.withTimeout(Promise.resolve(conn.peripheral.disconnectAsync()), DISCONNECT_TIMEOUT_MS, `Disconnect timeout for ${conn.address}`).catch(e => this.host.log.debug(`gatt: ${e.message}`));
        }
        this.host.log.debug(`gatt: ${conn.owner} closed ${conn.address} (${conn.id})`);
        this.releaseScanSoon();
    }
    cleanup(conn) {
        conn.closed = true;
        try {
            conn.peripheral.removeListener('disconnect', conn.onDisconnect);
        }
        catch {
            // ignore
        }
        for (const [key, listener] of conn.listeners) {
            try {
                conn.chars.get(key)?.removeListener('data', listener);
            }
            catch {
                // ignore
            }
        }
        conn.listeners.clear();
        this.connections.delete(conn.id);
        this.host.onChange();
    }
}
exports.GattProxy = GattProxy;
//# sourceMappingURL=gatt-proxy.js.map
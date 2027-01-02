// GATT through remote radios: the commands of the GATT proxy (gattConnect,
// gattWrite, ...), carried out by the app of a radio instead of the gateway's
// own controller. An adapter cannot tell the difference: the same payloads,
// the same answers, the same pushes (gattNotify, gattDisconnected), only the
// connection ids are "rgattN" and the answer of gattConnect names the radio.
//
//   gateway → app   `im` of type "radio" (sendToUI), one command with a request number:
//                   { op: 'connect', req, address, connectTimeoutMs, mtu? }
//                   { op: 'subscribe' | 'unsubscribe' | 'read' | 'descriptors', req, conn, characteristic, service?, passive? }
//                   { op: 'write', req, conn, characteristic, service?, data, withoutResponse? }
//                   { op: 'writeAndSubscribe', req, conn, characteristic, service?, data, withoutResponse?,
//                     subscribeCharacteristic, subscribeService? }
//                   { op: 'readDescriptor' | 'writeDescriptor', req, conn, characteristic, service?, descriptor, data? }
//                   { op: 'disconnect', req, conn }
//   app → gateway   sendTo 'radio:result' { token, req, ok: true, conn?, characteristics?, mtu?, data?, descriptors? }
//                                         or { token, req, error }
//                   sendTo 'radio:notify' { token, conn, service, characteristic, data }
//                   sendTo 'radio:disconnected' { token, conn, reason }
//
// `conn` is the app's own number of a connection. A result that comes after
// its request timed out is answered with code STALE, and the app drops what
// it connected for it.
//
// 'writeAndSubscribe' is one command on purpose: the app writes, and on the
// write response enables the notifications at once, without asking the gateway
// in between - two commands would put two trips over socket and Wi-Fi into a
// handshake that does not wait for them (Matter's BTP). It is only sent to an
// app that said `writeAndSubscribe: true` in its hello; it is never split.
//
// Every connection belongs to the instance that opened it, as in the GATT
// proxy. The operations of one connection never overlap; one connect at a
// time per radio. A radio that goes takes its connections with it.
//
// The receivers of other adapters (suppliers.ts) do the same as an app. Only the
// way is another one: the commands are sent to their adapter as `gateway:gatt`,
// and it sends `gateway:result`, `gateway:notify` and `gateway:disconnected`, all
// with the `gatewayId` in place of the token.

import { normalizeUuid } from './uuid';
import type { AdapterTimers } from './timers';
import type { RemoteRadio } from './radios';
import { type GatewayInfo, isSupplierId } from './suppliers';
import type {
    GattCharacteristicInfo,
    GattCharPayload,
    GattConnectPayload,
    GattConnectResult,
    GattConnectionInfo,
    GattDescriptorPayload,
    GattDescriptorWritePayload,
    GattSubscribePayload,
    GattWriteAndSubscribePayload,
    GattWritePayload,
} from '../types';

interface MinimalLogger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
    debug(msg: string): void;
}

/** Who carries out the commands: an app, or the receiver of another adapter. */
export type GattRadio = RemoteRadio | GatewayInfo;

/** What the radio GATT needs from the gateway. */
export interface RadioGattHost {
    log: MinimalLogger;
    timers: AdapterTimers;
    /** The registered radio, or the receiver of another adapter that is online, of an id. */
    radio(id: string): GattRadio | undefined;
    /** Send a command to the app of a radio, or to the adapter of a receiver. */
    push(radio: GattRadio, data: Record<string, unknown>): void;
    /** Push a message to an instance (the owner of a connection). */
    send(instance: string, command: string, message: unknown): void;
    /** The set of connections changed. */
    onChange(): void;
}

interface RadioConn {
    id: string;
    owner: string;
    address: string;
    radio: string;
    /** The app's number of the connection. */
    conn: number | string;
    characteristics: GattCharacteristicInfo[];
    /** "service/char" and bare "char" keys of the characteristics. */
    keys: Set<string>;
    mtu: number;
    since: number;
    closed: boolean;
    ops: Promise<unknown>;
}

interface Pending {
    radio: string;
    resolve: (answer: Record<string, unknown>) => void;
    reject: (e: Error) => void;
    timer: ioBroker.Timeout | undefined;
}

/** Prefix of the ids of connections through a radio. */
export const RADIO_CONNECTION_PREFIX = 'rgatt';
/** An operation through a radio: the gateway's 5 s plus the way over socket and Wi-Fi. */
export const RADIO_OP_TIMEOUT_MS = 8000;
/** A connect through a radio: its connect timeout plus service discovery and the way. */
export const RADIO_CONNECT_EXTRA_MS = 15000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15000;
const DISCONNECT_TIMEOUT_MS = 5000;
const ATT_DEFAULT_MTU = 23;
const ATT_MAX_MTU = 517;
const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;
const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;

/** A string or a number as text; anything else as empty (no "[object Object]"). */
function str(value: unknown): string {
    return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}

function clampMs(value: unknown, def: number, max: number): number {
    const n = parseInt(value as string, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
}

function requestedMtu(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') {
        return undefined;
    }
    const n = typeof value === 'number' ? Math.floor(value) : typeof value === 'string' ? parseInt(value, 10) : NaN;
    if (!Number.isFinite(n)) {
        throw new Error(`Invalid mtu ${JSON.stringify(value)}`);
    }
    return Math.min(Math.max(n, ATT_DEFAULT_MTU), ATT_MAX_MTU);
}

interface CharacteristicKey {
    uuid: string;
    key: string;
    service?: string;
}

function characteristicKey(p: { characteristic?: unknown; service?: unknown }): CharacteristicKey {
    const uuid = normalizeUuid(str(p?.characteristic));
    if (!uuid) {
        throw new Error('characteristic is required');
    }
    const service = str(p?.service) ? normalizeUuid(str(p.service)) : undefined;
    return { uuid, key: service ? `${service}/${uuid}` : uuid, service };
}

/** The characteristics as the app reported them, normalized as the GATT proxy reports them. */
function characteristicsOf(value: unknown): GattCharacteristicInfo[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const list: GattCharacteristicInfo[] = [];
    for (const c of value) {
        if (!c || typeof c !== 'object') {
            continue;
        }
        const { serviceUuid, uuid, properties } = c as Record<string, unknown>;
        const u = normalizeUuid(str(uuid));
        if (!u) {
            continue;
        }
        list.push({
            serviceUuid: normalizeUuid(str(serviceUuid)),
            uuid: u,
            properties: Array.isArray(properties) ? properties.filter(p => typeof p === 'string') : [],
        });
    }
    return list;
}

export class RadioGatt {
    private readonly host: RadioGattHost;
    private readonly connections = new Map<string, RadioConn>();
    private readonly pending = new Map<number, Pending>();
    private readonly connectLocks = new Map<string, Promise<unknown>>();
    private readonly connecting = new Set<string>();
    private counter = 0;
    private requests = 0;

    public constructor(host: RadioGattHost) {
        this.host = host;
    }

    public get size(): number {
        return this.connections.size;
    }

    /** Whether a connection id is one of ours. */
    public owns(connectionId: unknown): boolean {
        return typeof connectionId === 'string' && connectionId.startsWith(RADIO_CONNECTION_PREFIX);
    }

    public hasOwner(owner: string): boolean {
        for (const c of this.connections.values()) {
            if (c.owner === owner) {
                return true;
            }
        }
        return false;
    }

    /** The owner of a connection to an address, if there is one. */
    public ownerOf(address: string): { owner: string; radio: string } | undefined {
        for (const c of this.connections.values()) {
            if (c.address === address) {
                return { owner: c.owner, radio: c.radio };
            }
        }
        return undefined;
    }

    /** An established, connecting or queued remote link to this exact address. */
    public hasWorkFor(address: string): boolean {
        const key = address.toLowerCase();
        return this.connecting.has(key) || this.ownerOf(key) !== undefined;
    }

    public countOf(radio: string): number {
        let n = 0;
        for (const c of this.connections.values()) {
            if (c.radio === radio) {
                n++;
            }
        }
        return n;
    }

    public list(): (GattConnectionInfo & { radio: string })[] {
        return [...this.connections.values()].map(c => ({
            connectionId: c.id,
            owner: c.owner,
            address: c.address,
            since: c.since,
            radio: c.radio,
        }));
    }

    public async connect(
        owner: string,
        radio: GattRadio,
        payload: GattConnectPayload,
    ): Promise<GattConnectResult & { radio: string }> {
        const address = String(payload?.address || '')
            .trim()
            .toLowerCase();
        if (!MAC_RE.test(address)) {
            throw new Error(`Invalid address "${String(payload?.address)}"`);
        }
        const connectMs = clampMs(payload.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, 60000);
        const mtu = requestedMtu(payload.mtu);
        if (this.connecting.has(address)) {
            throw new Error(`A connect to ${address} is already in progress`);
        }
        this.connecting.add(address);
        try {
            for (const c of [...this.connections.values()]) {
                if (c.address !== address) {
                    continue;
                }
                if (c.owner !== owner) {
                    throw new Error(`${address} is already connected by ${c.owner}`);
                }
                this.host.log.debug(`gatt: ${owner} reconnects ${address}, closing ${c.id} first`);
                await this.close(c, true);
            }
            if (this.countOf(radio.id) >= radio.maxConnections) {
                throw new Error(`Radio ${radio.id} holds no more connections (max. ${radio.maxConnections})`);
            }
            const run = (): Promise<GattConnectResult & { radio: string }> =>
                this.doConnect(owner, radio, address, connectMs, mtu);
            const previous = this.connectLocks.get(radio.id) || Promise.resolve();
            const result = previous.then(run, run);
            this.connectLocks.set(
                radio.id,
                result.catch(() => undefined),
            );
            return await result;
        } finally {
            this.connecting.delete(address);
        }
    }

    private async doConnect(
        owner: string,
        radio: GattRadio,
        address: string,
        connectMs: number,
        mtu: number | undefined,
    ): Promise<GattConnectResult & { radio: string }> {
        this.host.log.debug(`gatt: ${owner} connecting ${address} through radio ${radio.id}...`);
        const answer = await this.request(
            radio,
            { op: 'connect', address, connectTimeoutMs: connectMs, ...(mtu ? { mtu } : {}) },
            connectMs + RADIO_CONNECT_EXTRA_MS,
            `Connect timeout for ${address}`,
        );
        const conn = answer.conn;
        if (typeof conn !== 'number' && typeof conn !== 'string') {
            throw new Error(`Radio ${radio.id} answered the connect to ${address} without a connection`);
        }
        const characteristics = characteristicsOf(answer.characteristics);
        const keys = new Set<string>();
        for (const c of characteristics) {
            keys.add(`${c.serviceUuid}/${c.uuid}`);
            keys.add(c.uuid);
        }
        const linkMtu = Number(answer.mtu);
        const id = `${RADIO_CONNECTION_PREFIX}${++this.counter}`;
        const c: RadioConn = {
            id,
            owner,
            address,
            radio: radio.id,
            conn,
            characteristics,
            keys,
            mtu: Number.isFinite(linkMtu) && linkMtu >= ATT_DEFAULT_MTU ? linkMtu : ATT_DEFAULT_MTU,
            since: Date.now(),
            closed: false,
            ops: Promise.resolve(),
        };
        this.connections.set(id, c);
        this.host.onChange();
        this.host.log.debug(
            `gatt: ${owner} connected ${address} through radio ${radio.id} as ${id} (${characteristics.length} characteristics, MTU ${c.mtu})`,
        );
        return { connectionId: id, address, characteristics, mtu: c.mtu, radio: radio.id };
    }

    public subscribe(owner: string, p: GattSubscribePayload): Promise<void> {
        return this.op(owner, p, 'subscribe', { passive: !!p.passive }, RADIO_OP_TIMEOUT_MS, 'Subscribe').then(
            () => undefined,
        );
    }

    public unsubscribe(owner: string, p: GattCharPayload): Promise<void> {
        return this.op(owner, p, 'unsubscribe', {}, RADIO_OP_TIMEOUT_MS, 'Unsubscribe').then(() => undefined);
    }

    public write(owner: string, p: GattWritePayload): Promise<void> {
        return this.writeOp(owner, p, 'write', {}, 'Write');
    }

    /** Write, and subscribe on the write response: one command for the app (see the header). */
    public writeAndSubscribe(owner: string, p: GattWriteAndSubscribePayload): Promise<void> {
        let source: CharacteristicKey;
        try {
            const c = this.getConn(owner, p?.connectionId);
            if (!str(p?.subscribeCharacteristic)) {
                throw new Error('subscribeCharacteristic is required');
            }
            source = characteristicKey({ characteristic: p.subscribeCharacteristic, service: p.subscribeService });
            if (!c.keys.has(source.key)) {
                throw new Error(`Characteristic ${source.key} not found on ${c.address}`);
            }
            if (this.host.radio(c.radio)?.writeAndSubscribe === false) {
                throw new Error(noWriteAndSubscribe(c.radio));
            }
        } catch (e) {
            return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
        return this.writeOp(
            owner,
            p,
            'writeAndSubscribe',
            {
                subscribeCharacteristic: source.uuid,
                ...(source.service ? { subscribeService: source.service } : {}),
            },
            'Write and subscribe',
        );
    }

    private writeOp(
        owner: string,
        p: GattWritePayload,
        op: string,
        extra: Record<string, unknown>,
        what: string,
    ): Promise<void> {
        const hex = String(p?.data ?? '');
        if (!HEX_RE.test(hex)) {
            return Promise.reject(new Error('data must be a HEX string'));
        }
        let c: RadioConn;
        try {
            c = this.getConn(owner, p?.connectionId);
        } catch (e) {
            return Promise.reject(e as Error);
        }
        const length = hex.length / 2;
        const max = c.mtu - 3;
        let timeoutMs = RADIO_OP_TIMEOUT_MS;
        if (length > max) {
            if (p.withoutResponse) {
                let key: string;
                try {
                    key = characteristicKey(p).key;
                } catch (e) {
                    return Promise.reject(e as Error);
                }
                return Promise.reject(
                    new Error(
                        `${length} bytes do not fit into a write without response on ${key} (MTU ${c.mtu}: max. ${max} bytes)`,
                    ),
                );
            }
            // A long write: one prepare-write round trip per part.
            timeoutMs += Math.ceil(length / (c.mtu - 5)) * 200;
        }
        return this.op(
            owner,
            p,
            op,
            { data: hex.toLowerCase(), withoutResponse: !!p.withoutResponse, ...extra },
            timeoutMs,
            what,
        ).then(() => undefined);
    }

    public read(owner: string, p: GattCharPayload): Promise<string> {
        return this.op(owner, p, 'read', {}, RADIO_OP_TIMEOUT_MS, 'Read').then(a => hexOf(a.data));
    }

    public descriptors(owner: string, p: GattCharPayload): Promise<string[]> {
        return this.op(owner, p, 'descriptors', {}, RADIO_OP_TIMEOUT_MS, 'Descriptor discovery').then(a =>
            Array.isArray(a.descriptors) ? a.descriptors.map(d => normalizeUuid(str(d))).filter(Boolean) : [],
        );
    }

    public readDescriptor(owner: string, p: GattDescriptorPayload): Promise<string> {
        const descriptor = normalizeUuid(str(p?.descriptor));
        if (!descriptor) {
            return Promise.reject(new Error('descriptor is required'));
        }
        return this.op(owner, p, 'readDescriptor', { descriptor }, RADIO_OP_TIMEOUT_MS, 'Read').then(a =>
            hexOf(a.data),
        );
    }

    public writeDescriptor(owner: string, p: GattDescriptorWritePayload): Promise<void> {
        const hex = String(p?.data ?? '');
        if (!HEX_RE.test(hex)) {
            return Promise.reject(new Error('data must be a HEX string'));
        }
        const descriptor = normalizeUuid(str(p?.descriptor));
        if (!descriptor) {
            return Promise.reject(new Error('descriptor is required'));
        }
        return this.op(
            owner,
            p,
            'writeDescriptor',
            { descriptor, data: hex.toLowerCase() },
            RADIO_OP_TIMEOUT_MS,
            'Write',
        ).then(() => undefined);
    }

    public async disconnect(owner: string, connectionId: string): Promise<void> {
        await this.close(this.getConn(owner, connectionId), true);
    }

    /** Close every connection of an instance (it died or unsubscribed everything). */
    public async dropOwner(owner: string): Promise<number> {
        const mine = [...this.connections.values()].filter(c => c.owner === owner);
        for (const c of mine) {
            await this.close(c, true);
        }
        return mine.length;
    }

    /**
     * A radio went, or may no longer connect: its connections end, their owners hear
     * `gattDisconnected`, and what was waiting for it fails.
     *
     * @param radioId the radio
     * @param reason why, for the owners
     * @param tell also ask the app to drop the links (it is still there)
     */
    public dropRadio(radioId: string, reason: string, tell: boolean): number {
        const radio = tell ? this.host.radio(radioId) : undefined;
        const mine = [...this.connections.values()].filter(c => c.radio === radioId);
        for (const c of mine) {
            this.cleanup(c);
            if (radio) {
                this.host.push(radio, { op: 'disconnect', req: ++this.requests, conn: c.conn });
            }
            this.host.send(c.owner, 'gattDisconnected', { connectionId: c.id, address: c.address, reason });
        }
        for (const [req, p] of this.pending) {
            if (p.radio === radioId) {
                this.pending.delete(req);
                this.host.timers.clearTimeout(p.timer);
                p.reject(new Error(`Radio ${radioId}: ${reason}`));
            }
        }
        return mine.length;
    }

    /** The gateway stops: forget everything (the radios hear "bye"). */
    public clear(): void {
        for (const c of [...this.connections.values()]) {
            this.cleanup(c);
        }
        for (const [req, p] of this.pending) {
            this.pending.delete(req);
            this.host.timers.clearTimeout(p.timer);
            p.reject(new Error('The gateway stops'));
        }
    }

    /**
     * `radio:result` of a radio. False when nothing waits for it any more (it came too late,
     * or belongs to another radio): the app then drops what it made for it.
     *
     * @param radio the radio that sent it
     * @param payload the message
     */
    public handleResult(radio: GattRadio, payload: Record<string, unknown>): boolean {
        const req = Number(payload.req);
        const p = this.pending.get(req);
        if (!p || p.radio !== radio.id) {
            return false;
        }
        this.pending.delete(req);
        this.host.timers.clearTimeout(p.timer);
        if (payload.error !== undefined && payload.error !== null && payload.error !== '') {
            p.reject(new Error(str(payload.error) || 'failed'));
        } else {
            p.resolve(payload);
        }
        return true;
    }

    /**
     * `radio:notify`: a notification or indication for the owner of the connection.
     *
     * @param radio the radio that sent it
     * @param payload the message
     */
    public handleNotify(radio: GattRadio, payload: Record<string, unknown>): void {
        const c = this.byConn(radio.id, payload.conn);
        if (!c) {
            return;
        }
        const data = str(payload.data);
        if (!HEX_RE.test(data)) {
            return;
        }
        this.host.send(c.owner, 'gattNotify', {
            connectionId: c.id,
            service: normalizeUuid(str(payload.service)),
            characteristic: normalizeUuid(str(payload.characteristic)),
            data: data.toLowerCase(),
        });
    }

    /**
     * `radio:disconnected`: the link dropped without the owner asking for it.
     *
     * @param radio the radio that sent it
     * @param payload the message
     */
    public handleDisconnected(radio: GattRadio, payload: Record<string, unknown>): void {
        const c = this.byConn(radio.id, payload.conn);
        if (!c) {
            return;
        }
        this.cleanup(c);
        const reason = str(payload.reason) || 'disconnected';
        this.host.log.debug(`gatt: ${c.address} (${c.id}, radio ${c.radio}) disconnected: ${reason}`);
        this.host.send(c.owner, 'gattDisconnected', { connectionId: c.id, address: c.address, reason });
    }

    // --- internals ---------------------------------------------------------

    private byConn(radioId: string, conn: unknown): RadioConn | undefined {
        for (const c of this.connections.values()) {
            if (c.radio === radioId && String(c.conn) === String(conn)) {
                return c;
            }
        }
        return undefined;
    }

    private getConn(owner: string, connectionId: unknown): RadioConn {
        const c = this.connections.get(str(connectionId));
        if (!c || c.closed) {
            throw new Error(`Unknown or closed connection "${String(connectionId)}"`);
        }
        if (c.owner !== owner) {
            throw new Error(`Connection ${c.id} belongs to ${c.owner}`);
        }
        return c;
    }

    private request(
        radio: GattRadio,
        data: Record<string, unknown>,
        timeoutMs: number,
        timeoutText: string,
    ): Promise<Record<string, unknown>> {
        const req = ++this.requests;
        return new Promise((resolve, reject) => {
            const p: Pending = { radio: radio.id, resolve, reject, timer: undefined };
            p.timer = this.host.timers.setTimeout(() => {
                if (this.pending.get(req) === p) {
                    this.pending.delete(req);
                    reject(new Error(timeoutText));
                }
            }, timeoutMs);
            this.pending.set(req, p);
            this.host.push(radio, { ...data, req });
        });
    }

    private op(
        owner: string,
        p: GattCharPayload,
        op: string,
        extra: Record<string, unknown>,
        timeoutMs: number,
        what: string,
    ): Promise<Record<string, unknown>> {
        let c: RadioConn;
        let key: CharacteristicKey;
        try {
            c = this.getConn(owner, p?.connectionId);
            key = characteristicKey(p);
        } catch (e) {
            return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
        if (!c.keys.has(key.key)) {
            return Promise.reject(new Error(`Characteristic ${key.key} not found on ${c.address}`));
        }
        const run = (): Promise<Record<string, unknown>> => {
            if (c.closed) {
                return Promise.reject(new Error(`Connection ${c.id} was closed`));
            }
            const radio = this.host.radio(c.radio);
            if (!radio) {
                return Promise.reject(new Error(`Radio ${c.radio} of connection ${c.id} is gone`));
            }
            return this.request(
                radio,
                {
                    op,
                    conn: c.conn,
                    characteristic: key.uuid,
                    ...(key.service ? { service: key.service } : {}),
                    ...extra,
                },
                timeoutMs,
                `${what} timeout on ${key.key}`,
            );
        };
        const result = c.ops.then(run, run);
        c.ops = result.catch(() => undefined);
        return result;
    }

    private async close(c: RadioConn, disconnectLink: boolean): Promise<void> {
        if (c.closed) {
            return;
        }
        this.cleanup(c);
        const radio = disconnectLink ? this.host.radio(c.radio) : undefined;
        if (radio) {
            await this.request(
                radio,
                { op: 'disconnect', conn: c.conn },
                DISCONNECT_TIMEOUT_MS,
                `Disconnect timeout for ${c.address}`,
            ).catch(e => this.host.log.debug(`gatt: ${(e as Error).message}`));
        }
        this.host.log.debug(`gatt: ${c.owner} closed ${c.address} (${c.id}, radio ${c.radio})`);
    }

    private cleanup(c: RadioConn): void {
        c.closed = true;
        this.connections.delete(c.id);
        this.host.onChange();
    }
}

/** Why a radio cannot serve a connection that needs `gattWriteAndSubscribe`. */
export function noWriteAndSubscribe(radioId: string): string {
    const why = isSupplierId(radioId) ? 'its adapter does not offer it' : 'its app is too old for Matter devices';
    return `Radio ${radioId} cannot write and subscribe in one step (${why})`;
}

function hexOf(value: unknown): string {
    const s = typeof value === 'string' ? value : '';
    return HEX_RE.test(s) ? s.toLowerCase() : '';
}

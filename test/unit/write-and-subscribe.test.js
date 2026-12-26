// gattWriteAndSubscribe: the write and the subscription are one step next to the
// radio (Matter's BTP handshake), on the own controller, through a remote radio
// and in the client helper.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const { GattProxy } = require('../../build/lib/gatt-proxy');
const { RadioGatt } = require('../../build/lib/radio-gatt');
const { RadioRegistry } = require('../../build/lib/radios');
const { BleGattConnection } = require('../../build/lib/ble-gateway-client');

const ADDRESS = 'c0:d6:3c:58:19:ba';
const OWNER = 'matter.0';
const C1 = '18ee2ef5263d4559959f4f9c429f9d11';
const C2 = '18ee2ef5263d4559959f4f9c429f9d12';
const KEY = 'k3y-of-the-tablet-0123456789';

const tick = () => new Promise(resolve => setImmediate(resolve));

async function failure(promise) {
    try {
        await promise;
    } catch (e) {
        return e.message;
    }
    throw new Error('should have failed');
}

/** A Matter device: answers the subscription to C2 by an indication, before the CCCD write is confirmed. */
function matterPeripheral() {
    const calls = [];
    const characteristic = (uuid, properties) => {
        const ch = new EventEmitter();
        ch.uuid = uuid;
        ch._serviceUuid = 'fff6';
        ch.properties = properties;
        return ch;
    };
    const c1 = characteristic(C1, ['write']);
    c1.writeAsync = async (data, withoutResponse) => {
        calls.push(`write ${data.toString('hex')}${withoutResponse ? ' without response' : ''}`);
        await tick();
        calls.push('write response');
    };
    const c2 = characteristic(C2, ['indicate']);
    c2.subscribeAsync = async () => {
        calls.push('subscribe');
        c2.emit('data', Buffer.from('656c04f40006', 'hex'), true);
        await tick();
        calls.push('subscribed');
    };
    c2.unsubscribeAsync = async () => calls.push('unsubscribe');
    const p = new EventEmitter();
    Object.assign(p, { id: 'c0d63c5819ba', state: 'disconnected', c1, c2, calls });
    p.gatt = new EventEmitter();
    p.gatt._mtu = 247;
    p.gatt._characteristics = {
        fff6: {
            [C1]: { startHandle: 0x10, valueHandle: 0x11, endHandle: 0x11 },
            [C2]: { startHandle: 0x12, valueHandle: 0x13, endHandle: 0x14 },
        },
    };
    p._noble = { _bindings: { _gatts: { [p.id]: p.gatt } } };
    p.connectAsync = async () => {
        p.state = 'connected';
    };
    p.discoverAllServicesAndCharacteristicsAsync = async () => ({ characteristics: [c1, c2] });
    p.disconnectAsync = async () => {
        p.state = 'disconnected';
    };
    return p;
}

describe('gattWriteAndSubscribe on the own controller', () => {
    let peripheral;
    let proxy;
    let sent;
    let connectionId;

    beforeEach(async () => {
        peripheral = matterPeripheral();
        sent = [];
        proxy = new GattProxy(
            {
                log: { info() {}, warn() {}, error() {}, debug() {} },
                timers: { setTimeout, clearTimeout, delay: ms => new Promise(resolve => setTimeout(resolve, ms)) },
                findPeripheral: async () => peripheral,
                suspendScan: async () => {},
                resumeScan: async () => {},
                send: (instance, command, message) => sent.push({ instance, command, message }),
                onChange: () => {},
            },
            { settleMs: 0, releaseDelayMs: 0, maxHoldMs: 0 },
        );
        ({ connectionId } = await proxy.connect(OWNER, { address: ADDRESS, mtu: 247 }));
    });

    afterEach(() => proxy.disconnectAll());

    const payload = (extra = {}) => ({
        connectionId,
        characteristic: C1.toUpperCase(),
        data: '656c04',
        subscribeCharacteristic: C2,
        ...extra,
    });

    it('subscribes right after the write response and lets nothing in between', async () => {
        const first = proxy.writeAndSubscribe(OWNER, payload());
        const second = proxy.write(OWNER, { connectionId, characteristic: C1, data: '05' });
        await Promise.all([first, second]);
        expect(peripheral.calls).to.deep.equal([
            'write 656c04',
            'write response',
            'subscribe',
            'subscribed',
            'write 05',
            'write response',
        ]);
    });

    it('forwards an indication that comes before the subscription is confirmed', async () => {
        const done = proxy.writeAndSubscribe(OWNER, payload());
        let resolved = false;
        void done.then(() => (resolved = true));
        while (!sent.length) {
            await tick();
        }
        expect(resolved).to.equal(false);
        await done;
        expect(sent).to.deep.equal([
            {
                instance: OWNER,
                command: 'gattNotify',
                message: { connectionId, service: 'fff6', characteristic: C2, data: '656c04f40006' },
            },
        ]);
    });

    it('works again after an unsubscribe and forwards every value once', async () => {
        await proxy.writeAndSubscribe(OWNER, payload());
        await proxy.unsubscribe(OWNER, { connectionId, characteristic: C2 });
        await proxy.writeAndSubscribe(OWNER, payload());
        expect(sent).to.have.length(2);
        expect(peripheral.c2.listenerCount('data')).to.equal(1);
    });

    it('does not subscribe when the device refuses the write, and fails at once', async () => {
        peripheral.c1.writeAsync = () => {
            // noble never settles the write after an ATT error; the patch reports it
            setImmediate(() => peripheral.gatt.emit('attError', peripheral.id, { requestOpcode: 0x12, handle: 0x11, code: 3 }));
            return new Promise(() => {});
        };
        const started = Date.now();
        expect(await failure(proxy.writeAndSubscribe(OWNER, payload()))).to.match(/ATT error 0x03/);
        expect(Date.now() - started).to.be.lessThan(1000);
        expect(peripheral.calls).to.deep.equal([]);
        expect(peripheral.c2.listenerCount('data')).to.equal(0);
    });

    it('reports a refused subscription as such', async () => {
        peripheral.c2.subscribeAsync = () => {
            setImmediate(() => peripheral.gatt.emit('attError', peripheral.id, { requestOpcode: 0x12, handle: 0x14, code: 3 }));
            return new Promise(() => {});
        };
        expect(await failure(proxy.writeAndSubscribe(OWNER, payload()))).to.contain(`on ${C2}`);
        expect(peripheral.c2.listenerCount('data')).to.equal(0);
    });

    it('writes nothing when one of the characteristics is missing', async () => {
        expect(await failure(proxy.writeAndSubscribe(OWNER, payload({ subscribeCharacteristic: 'fff9' })))).to.contain(
            'fff9 not found',
        );
        expect(await failure(proxy.writeAndSubscribe(OWNER, payload({ subscribeCharacteristic: undefined })))).to.equal(
            'subscribeCharacteristic is required',
        );
        expect(await failure(proxy.writeAndSubscribe(OWNER, payload({ data: 'x' })))).to.contain('HEX');
        expect(await failure(proxy.writeAndSubscribe('other.0', payload()))).to.contain('belongs to matter.0');
        expect(peripheral.calls).to.deep.equal([]);
    });
});

describe('gattWriteAndSubscribe through a remote radio', () => {
    function setup(hello) {
        const registry = new RadioRegistry();
        const { radio } = registry.register('web.0', 'c1', { id: 'tablet', key: KEY, gatt: true, ...hello });
        const pushes = [];
        const gatt = new RadioGatt({
            log: { info() {}, warn() {}, error() {}, debug() {} },
            timers: { setTimeout, clearTimeout, delay: () => Promise.resolve() },
            radio: id => registry.get(id),
            push: (_radio, data) => pushes.push(data),
            send() {},
            onChange() {},
        });
        const answer = (extra = {}) => gatt.handleResult(radio, { req: pushes.at(-1).req, ok: true, ...extra });
        const connect = async () => {
            const p = gatt.connect(OWNER, radio, { address: ADDRESS, mtu: 247 });
            await tick();
            answer({
                conn: 7,
                mtu: 247,
                characteristics: [
                    { serviceUuid: 'fff6', uuid: C1, properties: ['write'] },
                    { serviceUuid: 'fff6', uuid: C2, properties: ['indicate'] },
                ],
            });
            return (await p).connectionId;
        };
        return { registry, radio, gatt, pushes, answer, connect };
    }

    it('is one command for the app', async () => {
        const t = setup({ writeAndSubscribe: true });
        const connectionId = await t.connect();
        const done = t.gatt.writeAndSubscribe(OWNER, {
            connectionId,
            characteristic: C1,
            data: '656C04',
            subscribeCharacteristic: C2.toUpperCase(),
            subscribeService: '0000FFF6-0000-1000-8000-00805F9B34FB',
        });
        await tick();
        expect(t.pushes).to.have.length(2);
        expect(t.pushes[1]).to.deep.equal({
            op: 'writeAndSubscribe',
            req: t.pushes[1].req,
            conn: 7,
            characteristic: C1,
            data: '656c04',
            withoutResponse: false,
            subscribeCharacteristic: C2,
            subscribeService: 'fff6',
        });
        t.answer();
        await done;
        expect(t.pushes).to.have.length(2);
        t.gatt.clear();
    });

    it('is refused, not split, for an app that does not know it', async () => {
        const t = setup({});
        expect(t.radio.writeAndSubscribe).to.equal(false);
        const connectionId = await t.connect();
        const message = await failure(
            t.gatt.writeAndSubscribe(OWNER, {
                connectionId,
                characteristic: C1,
                data: '00',
                subscribeCharacteristic: C2,
            }),
        );
        expect(message).to.contain('cannot write and subscribe in one step');
        expect(t.pushes).to.have.length(1);
        t.gatt.clear();
    });

    it('counts only for a radio that offers GATT', () => {
        const registry = new RadioRegistry();
        registry.register('web.0', 'c1', { id: 'nokey', gatt: true, writeAndSubscribe: true });
        registry.register('web.0', 'c2', { id: 'full', key: KEY, gatt: true, writeAndSubscribe: true });
        expect(registry.info().map(r => [r.id, r.writeAndSubscribe])).to.deep.equal([
            ['nokey', false],
            ['full', true],
        ]);
    });
});

describe('writeAndSubscribe of the client helper', () => {
    it('listens before it sends', async () => {
        const received = [];
        const requests = [];
        const client = {
            request: async (command, message) => {
                requests.push({ command, message });
                conn.dispatchNotify(C2, 'fff6', Buffer.from('656c', 'hex'));
            },
        };
        const conn = new BleGattConnection(client, 'gatt1', ADDRESS, [], 247);
        await conn.writeAndSubscribe(C1, Buffer.from('656c04', 'hex'), C2, d => received.push(d.toString('hex')), {
            subscribeService: 'fff6',
        });
        expect(received).to.deep.equal(['656c']);
        expect(requests).to.have.length(1);
        expect(requests[0].command).to.equal('gattWriteAndSubscribe');
        expect(requests[0].message).to.include({
            characteristic: C1,
            data: '656c04',
            withoutResponse: false,
            subscribeCharacteristic: C2,
        });
    });

    it('stops listening when it failed', async () => {
        const received = [];
        const client = { request: () => Promise.reject(new Error('refused')) };
        const conn = new BleGattConnection(client, 'gatt1', ADDRESS, [], 247);
        expect(await failure(conn.writeAndSubscribe(C1, Buffer.alloc(1), C2, d => received.push(d)))).to.equal('refused');
        conn.dispatchNotify(C2, 'fff6', Buffer.alloc(1));
        expect(received).to.deep.equal([]);
    });
});

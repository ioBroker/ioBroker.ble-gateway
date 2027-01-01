// GATT through remote radios: the requests to the app and what comes back.
const { expect } = require('chai');
const { RadioGatt, RADIO_CONNECTION_PREFIX } = require('../../build/lib/radio-gatt');
const { RadioRegistry, hashKey, chooseRadio, RADIO_PREFERENCE_DB } = require('../../build/lib/radios');

const KEY = 'k3y-of-the-tablet-0123456789';
const HELLO = { id: 'a1b2c3d4e5f6', name: 'Tablet', key: KEY, gatt: true, maxConnections: 2 };
const DEVICE = 'c0:d6:3c:58:19:ba';
// Matter's BTP service with C1 (write) and C2 (indicate)
const CHARACTERISTICS = [
    {
        serviceUuid: '0000FFF6-0000-1000-8000-00805F9B34FB',
        uuid: '18EE2EF5-263D-4559-959F-4F9C429F9D11',
        properties: ['write'],
    },
    {
        serviceUuid: '0000FFF6-0000-1000-8000-00805F9B34FB',
        uuid: '18EE2EF5-263D-4559-959F-4F9C429F9D12',
        properties: ['indicate'],
    },
];
const C1 = '18ee2ef5263d4559959f4f9c429f9d11';
const C2 = '18ee2ef5263d4559959f4f9c429f9d12';

function setup() {
    const registry = new RadioRegistry();
    const radio = registry.register('web.0', 'c1', HELLO).radio;
    const pushes = [];
    const sent = [];
    const timers = new Map();
    let nextTimer = 0;
    const host = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        timers: {
            setTimeout: (cb, ms) => {
                const id = ++nextTimer;
                timers.set(id, { cb, ms });
                return id;
            },
            clearTimeout: id => timers.delete(id),
            delay: () => Promise.resolve(),
        },
        radio: id => registry.get(id),
        push: (r, data) => pushes.push({ radio: r.id, ...data }),
        send: (instance, command, message) => sent.push({ instance, command, message }),
        onChange() {},
    };
    const gatt = new RadioGatt(host);
    const answer = (extra = {}) => {
        const last = pushes[pushes.length - 1];
        return gatt.handleResult(radio, { req: last.req, ok: true, ...extra });
    };
    const fireTimers = () => {
        for (const [id, t] of [...timers]) {
            timers.delete(id);
            t.cb();
        }
    };
    return { registry, radio, gatt, pushes, sent, answer, fireTimers, timers };
}

// Lets the promise chain of an operation reach the push.
const tick = () => new Promise(resolve => setImmediate(resolve));

async function connected(t) {
    const p = t.gatt.connect('matter.0', t.radio, { address: DEVICE.toUpperCase(), mtu: 247 });
    await tick();
    expect(t.answer({ conn: 7, characteristics: CHARACTERISTICS, mtu: 247 })).to.equal(true);
    return p;
}

describe('RadioRegistry: GATT of a radio', () => {
    it('offers GATT only with a key', () => {
        const reg = new RadioRegistry();
        const r = reg.register('web.0', 'c1', HELLO).radio;
        expect(r.gatt).to.equal(true);
        expect(r.keyHash).to.equal(hashKey(KEY));
        expect(r.maxConnections).to.equal(2);
        expect(reg.register('web.0', 'c2', { id: 'nokey', gatt: true }).radio.gatt).to.equal(false);
        expect(reg.register('web.0', 'c3', { id: 'short', gatt: true, key: 'abc' }).radio.keyHash).to.equal('');
        expect(reg.register('web.0', 'c4', { id: 'off', key: KEY }).radio.gatt).to.equal(false);
        expect(reg.register('web.0', 'c5', { id: 'def', key: KEY, gatt: true }).radio.maxConnections).to.equal(4);
        expect(reg.info().find(i => i.id === 'a1b2c3d4e5f6').gatt).to.equal(true);
    });
});

describe('RadioGatt', () => {
    it('connects through the radio and reports like the GATT proxy', async () => {
        const t = setup();
        const result = await connected(t);
        expect(t.pushes[0]).to.include({ radio: 'a1b2c3d4e5f6', op: 'connect', address: DEVICE, mtu: 247 });
        expect(t.pushes[0].connectTimeoutMs).to.equal(15000);
        expect(result.connectionId).to.equal(`${RADIO_CONNECTION_PREFIX}1`);
        expect(result.radio).to.equal('a1b2c3d4e5f6');
        expect(result.mtu).to.equal(247);
        expect(result.characteristics[0]).to.deep.equal({ serviceUuid: 'fff6', uuid: C1, properties: ['write'] });
        expect(t.gatt.size).to.equal(1);
        expect(t.gatt.owns(result.connectionId)).to.equal(true);
        expect(t.gatt.owns('gatt1')).to.equal(false);
        expect(t.gatt.ownerOf(DEVICE)).to.deep.equal({ owner: 'matter.0', radio: 'a1b2c3d4e5f6' });
    });

    it('reports exact-address work while a remote connect is pending and established', async () => {
        const t = setup();
        const pending = t.gatt.connect('matter.0', t.radio, { address: DEVICE });
        expect(t.gatt.ownerOf(DEVICE)).to.equal(undefined);
        expect(t.gatt.hasWorkFor(DEVICE.toUpperCase())).to.equal(true);
        expect(t.gatt.hasWorkFor('aa:bb:cc:dd:ee:ff')).to.equal(false);
        await tick();
        expect(t.answer({ conn: 7, characteristics: CHARACTERISTICS, mtu: 247 })).to.equal(true);
        await pending;
        expect(t.gatt.hasWorkFor(DEVICE)).to.equal(true);
        const pendingOther = t.gatt.connect('matter.0', t.radio, { address: 'aa:bb:cc:dd:ee:ff' });
        expect(t.gatt.hasWorkFor('aa:bb:cc:dd:ee:ff')).to.equal(true);
        await tick();
        t.gatt.handleResult(t.radio, { req: t.pushes.at(-1).req, error: 'connect failed' });
        await pendingOther.catch(() => undefined);
        expect(t.gatt.hasWorkFor('aa:bb:cc:dd:ee:ff')).to.equal(false);
        expect(t.gatt.hasWorkFor(DEVICE)).to.equal(true);
    });

    it('carries the operations with the app’s connection number', async () => {
        const t = setup();
        const { connectionId } = await connected(t);

        const write = t.gatt.write('matter.0', { connectionId, service: 'fff6', characteristic: C1, data: 'ABCD' });
        await tick();
        expect(t.pushes[1]).to.include({ op: 'write', conn: 7, characteristic: C1, service: 'fff6', data: 'abcd' });
        expect(t.pushes[1].withoutResponse).to.equal(false);
        t.answer();
        await write;

        const sub = t.gatt.subscribe('matter.0', { connectionId, characteristic: C2 });
        await tick();
        expect(t.pushes[2]).to.include({ op: 'subscribe', conn: 7, characteristic: C2, passive: false });
        expect(t.pushes[2]).to.not.have.property('service');
        t.answer();
        await sub;

        const read = t.gatt.read('matter.0', { connectionId, characteristic: C1 });
        await tick();
        t.answer({ data: '0102FF' });
        expect(await read).to.equal('0102ff');

        const desc = t.gatt.descriptors('matter.0', { connectionId, characteristic: C2 });
        await tick();
        t.answer({ descriptors: ['00002902-0000-1000-8000-00805f9b34fb'] });
        expect(await desc).to.deep.equal(['2902']);
    });

    it('passes on the error of the app', async () => {
        const t = setup();
        const { connectionId } = await connected(t);
        const write = t.gatt.write('matter.0', { connectionId, characteristic: C1, data: '00' });
        await tick();
        const last = t.pushes[t.pushes.length - 1];
        t.gatt.handleResult(t.radio, { req: last.req, error: `ATT error 0x03 (write not permitted) on ${C1}` });
        try {
            await write;
            expect.fail('should have failed');
        } catch (e) {
            expect(e.message).to.equal(`ATT error 0x03 (write not permitted) on ${C1}`);
        }
    });

    it('refuses what the GATT proxy refuses', async () => {
        const t = setup();
        const { connectionId } = await connected(t);
        const fails = async (p, text) => {
            try {
                await p;
                expect.fail('should have failed');
            } catch (e) {
                expect(e.message).to.contain(text);
            }
        };
        await fails(t.gatt.read('other.0', { connectionId, characteristic: C1 }), 'belongs to matter.0');
        await fails(t.gatt.read('matter.0', { connectionId, characteristic: '2a00' }), 'Characteristic 2a00 not found');
        await fails(t.gatt.read('matter.0', { connectionId: 'rgatt99', characteristic: C1 }), 'Unknown or closed');
        await fails(
            t.gatt.write('matter.0', { connectionId, characteristic: C1, data: '00'.repeat(245), withoutResponse: true }),
            'do not fit into a write without response',
        );
        await fails(t.gatt.write('matter.0', { connectionId, characteristic: C1, data: 'xyz' }), 'HEX');
        await fails(t.gatt.connect('other.0', t.radio, { address: DEVICE }), 'already connected by matter.0');
        await fails(t.gatt.connect('matter.0', t.radio, { address: 'nonsense' }), 'Invalid address');
    });

    it('holds no more connections than the radio offers', async () => {
        const t = setup();
        await connected(t);
        const second = t.gatt.connect('matter.0', t.radio, { address: '11:22:33:44:55:66' });
        await tick();
        t.answer({ conn: 8, characteristics: [], mtu: 23 });
        await second;
        try {
            await t.gatt.connect('matter.0', t.radio, { address: '11:22:33:44:55:77' });
            expect.fail('should have failed');
        } catch (e) {
            expect(e.message).to.contain('max. 2');
        }
    });

    it('forwards notifications and link losses to the owner', async () => {
        const t = setup();
        const { connectionId } = await connected(t);
        t.gatt.handleNotify(t.radio, { conn: 7, service: 'FFF6', characteristic: C2.toUpperCase(), data: 'A1B2' });
        expect(t.sent[0]).to.deep.equal({
            instance: 'matter.0',
            command: 'gattNotify',
            message: { connectionId, service: 'fff6', characteristic: C2, data: 'a1b2' },
        });
        // another radio's connection 7 is not ours
        const other = t.registry.register('web.0', 'c9', { id: 'other' }).radio;
        t.gatt.handleNotify(other, { conn: 7, characteristic: C2, data: '00' });
        expect(t.sent).to.have.length(1);

        t.gatt.handleDisconnected(t.radio, { conn: 7, reason: 'link lost (status 8)' });
        expect(t.sent[1]).to.deep.equal({
            instance: 'matter.0',
            command: 'gattDisconnected',
            message: { connectionId, address: DEVICE, reason: 'link lost (status 8)' },
        });
        expect(t.gatt.size).to.equal(0);
    });

    it('tells the app that a late result is stale', async () => {
        const t = setup();
        const p = t.gatt.connect('matter.0', t.radio, { address: DEVICE });
        await tick();
        const req = t.pushes[0].req;
        t.fireTimers();
        try {
            await p;
            expect.fail('should have failed');
        } catch (e) {
            expect(e.message).to.equal(`Connect timeout for ${DEVICE}`);
        }
        expect(t.gatt.handleResult(t.radio, { req, ok: true, conn: 3, characteristics: [] })).to.equal(false);
        expect(t.gatt.size).to.equal(0);
    });

    it('closes the connections of a radio that goes', async () => {
        const t = setup();
        const { connectionId } = await connected(t);
        const read = t.gatt.read('matter.0', { connectionId, characteristic: C1 });
        await tick();
        expect(t.gatt.dropRadio('a1b2c3d4e5f6', 'radio gone', false)).to.equal(1);
        try {
            await read;
            expect.fail('should have failed');
        } catch (e) {
            expect(e.message).to.contain('radio gone');
        }
        expect(t.sent[0]).to.deep.include({ instance: 'matter.0', command: 'gattDisconnected' });
        expect(t.gatt.size).to.equal(0);
    });

    it('asks the app to drop the link on a disconnect', async () => {
        const t = setup();
        const { connectionId } = await connected(t);
        const p = t.gatt.disconnect('matter.0', connectionId);
        await tick();
        expect(t.pushes[t.pushes.length - 1]).to.include({ op: 'disconnect', conn: 7 });
        t.answer();
        await p;
        expect(t.gatt.size).to.equal(0);
        expect(t.gatt.hasOwner('matter.0')).to.equal(false);
    });
});

describe('chooseRadio', () => {
    const now = 1_000_000;
    const heard = entries => new Map(Object.entries(entries).map(([r, rssi]) => [r, { rssi, ts: now - 1000 }]));
    const allowed = () => undefined;

    it('keeps a device the host hears on the host', () => {
        expect(chooseRadio(heard({ local: -80, tab: -75 }), now, true, allowed)).to.deep.equal({ radio: 'local' });
        expect(chooseRadio(heard({ local: -80, tab: -80 }), now, true, allowed)).to.deep.equal({ radio: 'local' });
    });

    it('takes a radio that hears it clearly louder', () => {
        expect(RADIO_PREFERENCE_DB).to.equal(10);
        expect(chooseRadio(heard({ local: -90, tab: -80 }), now, true, allowed)).to.deep.equal({ radio: 'tab' });
        expect(chooseRadio(heard({ local: -90, tab: -81 }), now, true, allowed)).to.deep.equal({ radio: 'local' });
        expect(chooseRadio(heard({ local: -95, a: -70, b: -60 }), now, true, allowed)).to.deep.equal({ radio: 'b' });
    });

    it('takes the loudest radio where the host did not hear it', () => {
        expect(chooseRadio(heard({ a: -90, b: -60 }), now, true, allowed)).to.deep.equal({ radio: 'b' });
        expect(chooseRadio(heard({ a: -90 }), now, false, allowed)).to.deep.equal({ radio: 'a' });
    });

    it('passes over radios that may not connect, and what was heard long ago', () => {
        const refusal = r => (r === 'tab' ? 'Radio tab is not allowed' : undefined);
        expect(chooseRadio(heard({ local: -95, tab: -40 }), now, true, refusal)).to.deep.equal({ radio: 'local' });
        expect(chooseRadio(heard({ tab: -40 }), now, true, refusal)).to.deep.equal({
            radio: undefined,
            refusals: ['Radio tab is not allowed'],
        });
        const old = new Map([['tab', { rssi: -40, ts: now - 31000 }]]);
        expect(chooseRadio(old, now, true, allowed)).to.deep.equal({ radio: undefined, refusals: [] });
        expect(chooseRadio(undefined, now, true, allowed)).to.deep.equal({ radio: undefined, refusals: [] });
    });

    it('ignores what the own controller heard when there is none', () => {
        expect(chooseRadio(heard({ local: -40, tab: -90 }), now, false, allowed)).to.deep.equal({ radio: 'tab' });
    });
});

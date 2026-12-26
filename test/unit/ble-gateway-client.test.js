// The client helper: invalid gateway messages, subscriptions the gateway still has, and overlapping subscribes.
const { expect } = require('chai');
const { BleGatewayClient } = require('../../build/lib/ble-gateway-client');

const GATEWAY = 'ble-gateway.0';
const ALIVE = `system.adapter.${GATEWAY}.alive`;
const FROM = `system.adapter.${GATEWAY}`;

const tick = () => new Promise(resolve => setImmediate(resolve));

/** An adapter whose gateway answers only when the test says so. */
function fakeAdapter() {
    const fake = {
        logs: { debug: [], info: [], warn: [], error: [] },
        /** Every request to the gateway with its callback, in the order sent. */
        requests: [],
        adapter: {
            log: {
                debug: m => fake.logs.debug.push(m),
                info: m => fake.logs.info.push(m),
                warn: m => fake.logs.warn.push(m),
                error: m => fake.logs.error.push(m),
            },
            sendTo: (_instance, command, message, callback) => fake.requests.push({ command, message, callback }),
            subscribeForeignStatesAsync: () => Promise.resolve(),
            unsubscribeForeignStatesAsync: () => Promise.resolve(),
            getForeignStateAsync: () => Promise.resolve({ val: true }),
            // The delay before a re-subscribe runs at once, the timeouts of requests never
            setTimeout: (callback, ms) => (ms <= 2000 ? setImmediate(callback) : undefined),
            clearTimeout: timer => timer && clearImmediate(timer),
        },
        commands: command => fake.requests.filter(request => request.command === command),
    };
    return fake;
}

function packet(subscriptionId, extra = {}) {
    return { command: 'blePacket', from: FROM, message: { subscriptionId, address: 'aa:bb', rssi: -50, ...extra } };
}

/** A gateway that answers every request with `{ ok: true }` at once. */
function answerAll(fake) {
    const sendTo = fake.adapter.sendTo;
    fake.adapter.sendTo = (instance, command, message, callback) => {
        sendTo(instance, command, message, callback);
        callback?.({ ok: true });
    };
}

describe('BleGatewayClient', () => {
    const now = performance.now;
    let clock = 0;

    beforeEach(() => {
        clock = 1_000_000;
        performance.now = () => clock;
    });

    afterEach(() => {
        performance.now = now;
    });

    it('forwards opt-in GATT selectors but preserves the legacy payload', async () => {
        const fake = fakeAdapter();
        answerAll(fake);
        const client = new BleGatewayClient(fake.adapter);
        await client.gattConnect('aa:bb:cc:dd:ee:ff', { serviceUuid: 'fff0', characteristicUuids: ['fff1'] });
        await client.gattConnect('aa:bb:cc:dd:ee:ff');
        const [targeted, legacy] = fake.commands('gattConnect').map(r => r.message);
        expect(targeted).to.deep.equal({ ...legacy, serviceUuid: 'fff0', characteristicUuids: ['fff1'] });
        expect(legacy).to.not.have.property('serviceUuid');
        expect(legacy).to.not.have.property('characteristicUuids');
    });

    it('drops an invalid blePacket without calling the handler', async () => {
        const fake = fakeAdapter();
        answerAll(fake);
        const client = new BleGatewayClient(fake.adapter);
        const packets = [];
        await client.subscribe('s1', {}, p => packets.push(p));
        for (const message of [
            { command: 'blePacket', from: FROM, message: null },
            packet('s1', { address: 5 }),
            packet('s1', { manufacturerData: 5 }),
            packet('s1', { serviceData: [{ uuid: 'fff6' }] }),
            packet('s1', { serviceData: 'x' }),
        ]) {
            expect(client.handleMessage(message)).to.equal(true);
        }
        expect(packets).to.deep.equal([]);
        client.handleMessage(packet('s1', { manufacturerData: null, serviceData: [{ uuid: 'fff6', data: '0102' }] }));
        expect(packets).to.have.length(1);
        expect(packets[0].serviceData[0].data).to.deep.equal(Buffer.from('0102', 'hex'));
    });

    it('hands on the radio and the receivers', async () => {
        const fake = fakeAdapter();
        answerAll(fake);
        const client = new BleGatewayClient(fake.adapter);
        const packets = [];
        await client.subscribe('s1', {}, p => packets.push(p));
        const receivers = [{ radio: 'esphome.0:proxy-og', rssi: -50, ts: 1 }];
        client.handleMessage(packet('s1', { radio: 'esphome.0:proxy-og', receivers }));
        expect(packets[0].radio).to.equal('esphome.0:proxy-og');
        expect(packets[0].receivers).to.deep.equal(receivers);
    });

    it('drops invalid GATT messages', () => {
        const fake = fakeAdapter();
        const client = new BleGatewayClient(fake.adapter);
        for (const message of [
            { command: 'gattNotify', from: FROM, message: null },
            { command: 'gattNotify', from: FROM, message: { connectionId: 'gatt1', characteristic: 'fff1', data: 5 } },
            { command: 'gattNotify', from: FROM, message: { connectionId: 'gatt1', service: 5, characteristic: 'f' } },
            { command: 'gattDisconnected', from: FROM, message: null },
            { command: 'gattDisconnected', from: FROM, message: { connectionId: 'gatt1', reason: 5 } },
        ]) {
            expect(client.handleMessage(message)).to.equal(true);
        }
        expect(fake.logs.debug.filter(m => m.includes('sent an invalid'))).to.have.length(5);
    });

    it('tells the gateway once in 30 s to drop a subscription it still sends packets for', async () => {
        const fake = fakeAdapter();
        answerAll(fake);
        const client = new BleGatewayClient(fake.adapter);
        await client.watch();
        client.handleMessage(packet('gone'));
        client.handleMessage(packet('gone'));
        expect(fake.commands('unsubscribe').map(r => r.message)).to.deep.equal([{ subscriptionId: 'gone' }]);
        clock += 29_000;
        client.handleMessage(packet('gone'));
        expect(fake.commands('unsubscribe')).to.have.length(1);
        clock += 2_000;
        client.handleMessage(packet('gone'));
        expect(fake.commands('unsubscribe')).to.have.length(2);
    });

    it('drops a subscription again that was subscribed and removed after an earlier drop', async () => {
        const fake = fakeAdapter();
        answerAll(fake);
        const client = new BleGatewayClient(fake.adapter);
        await client.watch();
        client.handleMessage(packet('s1'));
        const packets = [];
        await client.subscribe('s1', {}, p => packets.push(p));
        await client.unsubscribe('s1');
        const before = fake.commands('unsubscribe').length;
        client.handleMessage(packet('s1'));
        expect(fake.commands('unsubscribe')).to.have.length(before + 1);
    });

    it('unsubscribes again when the gateway registered the subscription after the unsubscribe', async () => {
        const fake = fakeAdapter();
        const client = new BleGatewayClient(fake.adapter);
        const subscribing = client.subscribe('s1', {}, () => {});
        await tick();
        const [subscribe] = fake.commands('subscribe');
        const unsubscribing = client.unsubscribe('s1');
        fake.commands('unsubscribe')[0].callback({ ok: true });
        await unsubscribing;
        subscribe.callback({ ok: true });
        await tick();
        expect(fake.commands('unsubscribe')).to.have.length(2);
        fake.commands('unsubscribe')[1].callback({ ok: true });
        await subscribing;
        // The packets that were under way when it was dropped send no further unsubscribe
        client.handleMessage(packet('s1'));
        expect(fake.commands('unsubscribe')).to.have.length(2);
    });

    it('ignores the answer to a subscribe that a newer one for the same id replaced', async () => {
        const fake = fakeAdapter();
        const changes = [];
        const client = new BleGatewayClient(fake.adapter, GATEWAY, connected => changes.push(connected));
        const subscribing = client.subscribe('s1', {}, () => {});
        await tick();
        client.handleStateChange(ALIVE, { val: false });
        client.handleStateChange(ALIVE, { val: true });
        await tick();
        const [first, second] = fake.commands('subscribe');
        expect(second).to.not.equal(undefined);
        first.callback({ error: 'Unsubscribed or replaced while subscribing' });
        await subscribing;
        expect(changes).to.deep.equal([]);
        second.callback({ ok: true });
        await tick();
        expect(changes).to.deep.equal([true]);
        expect(fake.logs.warn.filter(m => m.includes('subscribe'))).to.deep.equal([]);
    });

    it('unsubscribes again when an older subscribe finished after the newer one and the unsubscribe', async () => {
        const fake = fakeAdapter();
        const client = new BleGatewayClient(fake.adapter);
        const subscribing = client.subscribe('s1', {}, () => {});
        await tick();
        client.handleStateChange(ALIVE, { val: false });
        client.handleStateChange(ALIVE, { val: true });
        await tick();
        const [first, second] = fake.commands('subscribe');
        second.callback({ ok: true });
        await tick();
        const unsubscribing = client.unsubscribe('s1');
        fake.commands('unsubscribe')[0].callback({ ok: true });
        await unsubscribing;
        first.callback({ ok: true });
        await tick();
        expect(fake.commands('unsubscribe')).to.have.length(2);
        expect(fake.commands('unsubscribe')[1].message).to.deep.equal({ subscriptionId: 's1' });
        fake.commands('unsubscribe')[1].callback({ ok: true });
        await subscribing;
    });

    it('never sends an unsubscribe of everything for a packet with an empty subscription id', async () => {
        const fake = fakeAdapter();
        const client = new BleGatewayClient(fake.adapter);
        expect(await client.watch()).to.equal(true);
        expect(client.handleMessage(packet(''))).to.equal(true);
        expect(fake.commands('unsubscribe')).to.deep.equal([]);
        expect(fake.logs.warn.concat(fake.logs.debug).some(m => m.includes('invalid'))).to.equal(true);
    });

    it('reports a failure of the newest subscribe', async () => {
        const fake = fakeAdapter();
        const changes = [];
        const client = new BleGatewayClient(fake.adapter, GATEWAY, connected => changes.push(connected));
        const subscribing = client.subscribe('s1', {}, () => {});
        await tick();
        fake.commands('subscribe')[0].callback({ error: 'Bluetooth adapter not powered on' });
        await subscribing;
        expect(fake.logs.warn.filter(m => m.includes('not powered on'))).to.have.length(1);
    });
});

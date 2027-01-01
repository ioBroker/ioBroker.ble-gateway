// The client helper: invalid gateway messages, subscriptions the gateway still has, and overlapping subscribes.
const { expect } = require('chai');
const {
    BleGatewayClient,
    BleGatewayRequestError,
    BleGatewayTimeoutError,
} = require('../../build/lib/ble-gateway-client');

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
            sendTo: (_instance, command, message, callback, options) =>
                fake.requests.push({ command, message, callback, options }),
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

    it('uses the existing full-discovery GATT payload with standard options', async () => {
        const fake = fakeAdapter();
        answerAll(fake);
        const client = new BleGatewayClient(fake.adapter);
        await client.gattConnect('AA:BB:CC:DD:EE:FF', {
            discoverTimeoutMs: 12000,
            connectTimeoutMs: 10000,
            mtu: 333,
            radio: 'tablet',
            writeAndSubscribe: true,
        });
        expect(fake.commands('gattConnect').map(r => r.message)).to.deep.equal([
            {
                address: 'aa:bb:cc:dd:ee:ff',
                discoverTimeoutMs: 12000,
                connectTimeoutMs: 10000,
                mtu: 333,
                radio: 'tablet',
                writeAndSubscribe: true,
            },
        ]);
    });

    describe('explicit local bonding', () => {
        const address = 'AA:BB:CC:DD:EE:FF';
        const features = ['gattBondingStatus', 'gattBonding'];
        const success = { ok: true, paired: true, bonded: true, newlyBonded: true };
        async function expectError(promise, code) {
            try {
                await promise;
                throw new Error('Expected request rejection');
            } catch (error) {
                expect(error).to.be.instanceOf(BleGatewayRequestError);
                expect(error.code).to.equal(code);
                return error;
            }
        }
        function answer(fake, featureList, replies = {}) {
            const send = fake.adapter.sendTo;
            fake.adapter.sendTo = (instance, command, message, callback, options) => {
                send(instance, command, message, callback, options);
                callback?.(command === 'getStatus' ? { features: featureList } : replies[command]);
            };
        }
        it('queries the exact address read-only even when the pairing feature is disabled', async () => {
            const fake = fakeAdapter();
            answer(fake, ['gattBondingStatus'], { gattBondingStatus: { ok: true, paired: false, bonded: false } });
            const client = new BleGatewayClient(fake.adapter);
            expect(await client.gattBondingStatus(address)).to.deep.equal({ ok: true, paired: false, bonded: false });
            expect(fake.requests.map(r => [r.command, r.message, r.options.timeout])).to.deep.equal([
                ['getStatus', {}, 11000],
                ['gattBondingStatus', { address: address.toLowerCase() }, 11000],
            ]);
            await expectError(client.gattBond(address, { confirm: true }), 'BONDING_UNAVAILABLE');
            expect(fake.commands('gattBond')).to.have.length(0);
        });
        it('requires explicit true and an exact address before any request; omits pairable permission by default', async () => {
            const fake = fakeAdapter();
            answer(fake, features, { gattBond: success });
            const client = new BleGatewayClient(fake.adapter);
            for (const options of [
                undefined,
                {},
                { confirm: false },
                { confirm: 'true' },
                { confirm: true, name: '' },
            ]) {
                await expectError(client.gattBond(address, options), 'BONDING_NOT_AUTHORIZED');
            }
            await expectError(client.gattBond('aa:bb', { confirm: true }), 'BONDING_NOT_AUTHORIZED');
            await expectError(client.gattBondingStatus('aa:bb'), 'INVALID_ADDRESS');
            expect(fake.requests).to.have.length(0);
            expect(await client.gattBond(address, { confirm: true })).to.deep.equal(success);
            await client.gattBond(address, { confirm: true, name: 'EXACT-device', allowTemporaryPairable: false });
            await client.gattBond(address, { confirm: true, name: 'EXACT-device', allowTemporaryPairable: true });
            expect(fake.commands('gattBond').map(r => r.message)).to.deep.equal([
                { address: address.toLowerCase(), confirm: true },
                { address: address.toLowerCase(), confirm: true, name: 'EXACT-device' },
                { address: address.toLowerCase(), confirm: true, name: 'EXACT-device', allowTemporaryPairable: true },
            ]);
            expect(fake.commands('gattBond').every(r => r.options.timeout === 151000)).to.equal(true);
        });
        it('preserves new and existing bond results and machine-readable server errors', async () => {
            const fake = fakeAdapter();
            answer(fake, features, { gattBond: { ...success, newlyBonded: false } });
            const client = new BleGatewayClient(fake.adapter);
            expect(await client.gattBond(address, { confirm: true })).to.deep.equal({ ...success, newlyBonded: false });
            const rejected = fakeAdapter();
            answer(rejected, features, {
                gattBondingStatus: { error: 'No BlueZ status', code: 'BONDING_UNAVAILABLE' },
                gattBond: { error: 'Controller unavailable after handover', code: 'BONDING_RECOVERY_REQUIRED' },
            });
            const other = new BleGatewayClient(rejected.adapter);
            const statusError = await expectError(other.gattBondingStatus(address), 'BONDING_UNAVAILABLE');
            expect(statusError.message).to.equal('No BlueZ status');
            const bondError = await expectError(
                other.gattBond(address, { confirm: true }),
                'BONDING_RECOVERY_REQUIRED',
            );
            expect(bondError.message).to.equal('Controller unavailable after handover');
            expect(rejected.commands('gattBond')).to.have.length(1);
        });
        it('does not send new commands to an older gateway or offline instance', async () => {
            for (const oldFeatures of [undefined, [], ['gattConnect']]) {
                const fake = fakeAdapter();
                answer(fake, oldFeatures);
                const client = new BleGatewayClient(fake.adapter);
                await expectError(client.gattBondingStatus(address), 'BONDING_UNAVAILABLE');
                await expectError(client.gattBond(address, { confirm: true }), 'BONDING_UNAVAILABLE');
                expect(fake.requests.map(r => r.command)).to.deep.equal(['getStatus', 'getStatus']);
            }
            const down = fakeAdapter();
            down.adapter.getForeignStateAsync = async () => ({ val: false });
            const client = new BleGatewayClient(down.adapter);
            await expectError(client.gattBondingStatus(address), 'BONDING_UNAVAILABLE');
            await expectError(client.gattBond(address, { confirm: true }), 'BONDING_UNAVAILABLE');
            expect(down.requests).to.have.length(0);
        });
        it('never promotes incomplete or malformed success responses to a persistent bond', async () => {
            for (const bad of [
                undefined,
                {},
                { ok: true },
                { ...success, bonded: false },
                { ...success, paired: false },
                { ...success, newlyBonded: 'yes' },
            ]) {
                const fake = fakeAdapter();
                answer(fake, features, { gattBond: bad, gattBondingStatus: { ok: true, paired: 'yes' } });
                const client = new BleGatewayClient(fake.adapter);
                await expectError(client.gattBond(address, { confirm: true }), 'BONDING_FAILED');
                await expectError(client.gattBondingStatus(address), 'BONDING_UNAVAILABLE');
            }
        });
        it('uses the exact 150 s local deadline and 151 s transport deadline, with no retry on timeout', async () => {
            const fake = fakeAdapter();
            const timers = new Map();
            fake.adapter.setTimeout = (cb, ms) => {
                const handle = { ms };
                timers.set(handle, cb);
                return handle;
            };
            fake.adapter.clearTimeout = handle => timers.delete(handle);
            const client = new BleGatewayClient(fake.adapter);
            const pending = client.gattBond(address, { confirm: true }).catch(e => e);
            await tick();
            expect(fake.commands('getStatus')).to.have.length(1);
            expect([...timers.keys()].map(h => h.ms)).to.deep.equal([10000]);
            fake.commands('getStatus')[0].callback({ features });
            await tick();
            expect(fake.commands('gattBond')).to.have.length(1);
            expect([...timers.keys()].map(h => h.ms)).to.deep.equal([150000]);
            const request = fake.commands('gattBond')[0];
            expect(request.options.timeout).to.equal(151000);
            const [handle, onTimeout] = [...timers.entries()][0];
            timers.delete(handle);
            onTimeout();
            const error = await pending;
            expect(error).to.be.instanceOf(BleGatewayTimeoutError);
            expect(error.message).to.include('150000 ms');
            request.callback(success);
            await tick();
            expect(fake.commands('gattBond')).to.have.length(1);
            expect(timers.size).to.equal(0);
        });
        it('snapshots explicit pairing permission before asynchronous capability negotiation', async () => {
            const fake = fakeAdapter();
            const client = new BleGatewayClient(fake.adapter);
            const options = { confirm: true, name: 'Original', allowTemporaryPairable: false };
            const pending = client.gattBond(address, options);
            await tick();
            options.name = 'Changed';
            options.allowTemporaryPairable = true;
            fake.commands('getStatus')[0].callback({ features });
            await tick();
            const request = fake.commands('gattBond')[0];
            expect(request.message).to.deep.equal({ address: address.toLowerCase(), confirm: true, name: 'Original' });
            request.callback(success);
            expect(await pending).to.deep.equal(success);
        });
        it('does not dispatch pairing after gateway loss during capability negotiation', async () => {
            const fake = fakeAdapter();
            const client = new BleGatewayClient(fake.adapter);
            const pending = expectError(client.gattBond(address, { confirm: true }), 'BONDING_UNAVAILABLE');
            await tick();
            client.handleStateChange(ALIVE, { val: false });
            fake.commands('getStatus')[0].callback({ features });
            await pending;
            expect(fake.commands('gattBond')).to.have.length(0);
        });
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

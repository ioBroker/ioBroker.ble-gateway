// GATT through the receiver of another adapter: the whole adapter, with a simulated
// esphome.0 that carries out the commands.
const { expect } = require('chai');
const { useFakeController } = require('./fake-controller');
const { SupplierRegistry } = require('../../build/lib/suppliers');

const ADDRESS = 'a4:c1:38:12:34:56';
const PROXY = 'esphome.0:proxy-og';
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('GATT through the receiver of another adapter', () => {
    const createAdapter = useFakeController();
    let adapter;
    let commands; // what esphome.0 got, without `req`
    let results; // op → result, or a function that returns it
    let answers; // what esphome.0 got as answer to its results

    beforeEach(async () => {
        adapter = await createAdapter();
        commands = [];
        answers = [];
        results = {
            connect: {
                conn: 7,
                mtu: 185,
                characteristics: [
                    { serviceUuid: 'fff0', uuid: 'fff1', properties: ['read', 'notify'] },
                    { serviceUuid: 'fff0', uuid: 'fff2', properties: ['write'] },
                ],
            },
            read: { data: '0a0b' },
            readDescriptor: { data: '0100' },
            descriptors: { descriptors: ['2902'] },
        };
        const record = adapter.sendTo.bind(adapter);
        adapter.sendTo = (instance, command, msg, callback) => {
            if (command !== 'gateway:gatt') {
                return record(instance, command, msg, callback);
            }
            const { req, ...rest } = msg;
            commands.push({ instance, ...rest });
            setImmediate(async () => {
                const result = typeof results[msg.op] === 'function' ? await results[msg.op]() : results[msg.op];
                const { gatewayId } = msg;
                const ok = result?.error ? {} : { ok: true };
                answers.push(await message(instance, 'gateway:result', { gatewayId, req, ...ok, ...result }));
            });
        };
    });

    async function message(from, command, msg) {
        const callback = {};
        await adapter.options.message({ from: `system.adapter.${from}`, command, message: msg, callback });
        return adapter.sent.find(s => s.callback === callback)?.message;
    }
    const heard = (gatewayId = 'proxy-og', rssi = -60) =>
        message('esphome.0', 'gateway:advertisements', { gatewayId, items: [{ address: ADDRESS, rssi, data: '' }] });
    const announce = (extra = {}, gatewayId = 'proxy-og') =>
        message('esphome.0', 'gateway:announce', { gatewayId, gatt: true, ...extra });
    const connect = (extra = {}) => message('app.0', 'gattConnect', { address: ADDRESS, ...extra });
    const pushed = command => adapter.sent.filter(s => s.command === command).map(s => [s.instance, s.message]);

    /** Connects and returns a function that sends a command for the connection. */
    async function connected(extra) {
        await heard();
        await announce(extra);
        const { connectionId } = await connect();
        commands.length = 0;
        return (command, msg = {}) => message('app.0', command, { connectionId, ...msg });
    }

    it('connects and reports like the GATT proxy', async () => {
        await heard();
        expect(await announce({ maxConnections: 3, freeConnections: 2 })).to.deep.equal({ ok: true });
        const answer = await connect({ mtu: 200 });
        expect(answer).to.deep.include({ ok: true, address: ADDRESS, mtu: 185, radio: PROXY });
        expect(answer.characteristics).to.deep.equal(results.connect.characteristics);
        expect(commands).to.deep.equal([
            {
                instance: 'esphome.0',
                gatewayId: 'proxy-og',
                op: 'connect',
                address: ADDRESS,
                connectTimeoutMs: 15000,
                mtu: 200,
            },
        ]);
        const status = await message('admin.0', 'getStatus');
        expect(status.gateways[0]).to.include({
            id: PROXY,
            gatt: true,
            maxConnections: 3,
            freeConnections: 2,
            connections: 1,
        });
        expect(status.connections[0]).to.include({ owner: 'app.0', radio: PROXY });
    });

    it('sends the commands an app gets, and hands the results back', async () => {
        const send = await connected({ writeAndSubscribe: true });
        const c = { characteristic: 'fff1' };
        expect(await send('gattRead', c)).to.deep.equal({ ok: true, data: '0a0b' });
        expect(await send('gattDescriptors', c)).to.deep.equal({ ok: true, descriptors: ['2902'] });
        expect(await send('gattReadDescriptor', { ...c, descriptor: '2902' })).to.include({ data: '0100' });
        expect(await send('gattSubscribe', c)).to.deep.equal({ ok: true });
        expect(
            await send('gattWriteAndSubscribe', {
                characteristic: 'fff2',
                data: '01FF',
                subscribeCharacteristic: 'fff1',
            }),
        ).to.deep.equal({ ok: true });
        expect(await send('gattDisconnect')).to.deep.equal({ ok: true });
        expect(commands.map(({ op, conn, characteristic, data }) => [op, conn, characteristic, data])).to.deep.equal([
            ['read', 7, 'fff1', undefined],
            ['descriptors', 7, 'fff1', undefined],
            ['readDescriptor', 7, 'fff1', undefined],
            ['subscribe', 7, 'fff1', undefined],
            ['writeAndSubscribe', 7, 'fff2', '01ff'],
            ['disconnect', 7, undefined, undefined],
        ]);
    });

    it('passes errors on', async () => {
        const send = await connected();
        results.read = { error: 'ATT error 0x02 (read not permitted) on fff1' };
        expect(await send('gattRead', { characteristic: 'fff1' })).to.deep.equal(results.read);
        results.connect = { error: 'No free connection' };
        expect((await connect()).error).to.equal('No free connection');
    });

    it('answers a result that comes too late with STALE', async () => {
        await heard();
        await announce();
        const realTimeout = adapter.setTimeout;
        adapter.setTimeout = (cb, ms) => realTimeout(cb, ms > 10000 ? 10 : ms);
        const late = results.connect;
        results.connect = () => tick(30).then(() => late);
        expect((await connect()).error).to.equal(`Connect timeout for ${ADDRESS}`);
        await tick(40);
        expect(answers.at(-1).code).to.equal('STALE');
    });

    it('takes notifications and the end of a link only from the receiver that holds the connection', async () => {
        await connected();
        const notify = { conn: 7, service: 'fff0', characteristic: 'fff1', data: 'BEEF' };
        await announce({}, 'other');
        for (const [gatewayId, conn] of [
            ['other', 7],
            ['proxy-og', 8],
        ]) {
            await message('esphome.0', 'gateway:notify', { ...notify, gatewayId, conn });
            await message('esphome.0', 'gateway:disconnected', { gatewayId, conn });
        }
        const unknown = await message('shelly.0', 'gateway:notify', { ...notify, gatewayId: 'proxy-og' });
        expect(unknown.code).to.equal('UNREGISTERED');
        expect([...pushed('gattNotify'), ...pushed('gattDisconnected')]).to.have.length(0);

        await message('esphome.0', 'gateway:notify', { ...notify, gatewayId: 'proxy-og' });
        expect(pushed('gattNotify')).to.deep.equal([
            ['app.0', { connectionId: 'rgatt1', service: 'fff0', characteristic: 'fff1', data: 'beef' }],
        ]);
        await message('esphome.0', 'gateway:disconnected', { gatewayId: 'proxy-og', conn: 7, reason: 'out of range' });
        expect(pushed('gattDisconnected')).to.deep.equal([
            ['app.0', { connectionId: 'rgatt1', address: ADDRESS, reason: 'out of range' }],
        ]);
    });

    it('tells the owner when the instance of the receiver stops', async () => {
        await connected();
        adapter.options.stateChange('system.adapter.esphome.0.alive', { val: false });
        await tick(0);
        expect(pushed('gattDisconnected')[0][1].reason).to.equal(`gateway ${PROXY} is offline (esphome.0 stopped)`);
        expect((await connect({ radio: PROXY })).error).to.equal(`Radio ${PROXY} is not connected`);
    });

    it('closes the connections of an owner that stops', async () => {
        await connected();
        adapter.options.stateChange('system.adapter.app.0.alive', { val: false });
        await tick(10);
        expect(commands.map(c => c.op)).to.deep.equal(['disconnect']);
    });

    describe('choice of the receiver', () => {
        it('takes the loudest one that connects devices and has a free connection', async () => {
            await heard('a', -50);
            await heard('b', -60);
            await heard('c', -70);
            await heard('d', -80);
            await announce({ gatt: false }, 'a');
            await announce({ freeConnections: 0 }, 'b');
            await announce({ freeConnections: 1 }, 'c');
            await announce({}, 'd');
            expect((await connect()).radio).to.equal('esphome.0:c');
            // its last connection is the one to this very device: a reconnect may have it
            await announce({ freeConnections: 0 }, 'c');
            expect((await connect()).radio).to.equal('esphome.0:c');
            expect((await connect({ radio: 'esphome.0:b' })).error).to.equal(
                'Gateway esphome.0:b has no free connection',
            );
        });

        it('passes over one without writeAndSubscribe if the connection needs it', async () => {
            await heard('a', -50);
            await heard('b', -60);
            await announce({}, 'a');
            await announce({ writeAndSubscribe: true }, 'b');
            expect((await connect({ writeAndSubscribe: true })).radio).to.equal('esphome.0:b');
            expect((await connect({ writeAndSubscribe: true, radio: 'esphome.0:a' })).error).to.equal(
                'Radio esphome.0:a cannot write and subscribe in one step (its adapter does not offer it)',
            );
        });

        it('waits for one that connects devices to hear the device', async () => {
            await heard('a', -50);
            await announce({}, 'b');
            const answer = connect({ discoverTimeoutMs: 1000 });
            await heard('b', -90);
            expect((await answer).radio).to.equal('esphome.0:b');
        });
    });
});

describe('gateway:announce', () => {
    it('refuses a message without a valid gatewayId', () => {
        for (const payload of [null, {}, { gatewayId: 'a:b', gatt: true }]) {
            const { response, id } = new SupplierRegistry().announce('esphome.0', payload);
            expect(response.code).to.equal('INVALID_PAYLOAD');
            expect(id).to.equal(undefined);
        }
    });

    it('counts as a sign of life; who was offline has to announce itself again', () => {
        const reg = new SupplierRegistry();
        const msg = { gatewayId: 'a', gatt: true };
        expect(reg.announce('esphome.0', msg, 0)).to.include({ cameOnline: true, newlyConnects: true });
        expect(reg.announce('esphome.0', msg, 50000)).to.include({ cameOnline: false, newlyConnects: false });
        expect(reg.expire(60000)).to.have.length(0);
        reg.senderOf('esphome.0', 'a', 100000);
        expect(reg.expire(110000)).to.have.length(0);
        expect(reg.expire(160000)).to.have.length(1);
        expect(reg.senderOf('esphome.0', 'a', 160000)).to.equal(undefined);
        reg.receive('esphome.0', { gatewayId: 'a', items: [] }, 170000);
        expect(reg.get('esphome.0:a').gatt).to.equal(false);
    });
});

// GattProxy against a simulated noble peripheral.
const { EventEmitter } = require('node:events');
const { expect } = require('chai');
const { GattProxy } = require('../../build/lib/gatt-proxy');
const { normalizeUuid } = require('../../build/lib/uuid');

const ADDRESS = 'aa:bb:cc:dd:ee:ff';
const OWNER = 'test.0';

function makeDescriptor(uuid, value) {
    const d = { uuid, value: Buffer.from(value, 'hex'), writes: [] };
    d.readValueAsync = async () => d.value;
    d.writeValueAsync = async data => {
        d.writes.push(data.toString('hex'));
    };
    return d;
}

function makeCharacteristic() {
    const ch = new EventEmitter();
    ch.uuid = 'fff1';
    ch._serviceUuid = 'fff0';
    ch.properties = ['read', 'write', 'writeWithoutResponse', 'notify'];
    ch.calls = [];
    ch.writeResult = () => Promise.resolve();
    ch.writeAsync = (data, withoutResponse) => {
        ch.calls.push(['write', data.toString('hex'), withoutResponse]);
        return ch.writeResult();
    };
    ch.readAsync = async () => Buffer.from('2a', 'hex');
    ch.subscribeAsync = async () => ch.calls.push(['subscribe']);
    ch.unsubscribeAsync = async () => ch.calls.push(['unsubscribe']);
    ch.descriptorList = [makeDescriptor('2902', '0000'), makeDescriptor('101', 'abcd')];
    ch.discoverDescriptorsAsync = async () => {
        ch.calls.push(['discoverDescriptors']);
        return ch.descriptorList;
    };
    return ch;
}

function makePeripheral(linkMtu = 247) {
    const p = new EventEmitter();
    p.id = 'aabbccddeeff';
    p.state = 'disconnected';
    p.connectOptions = [];
    p.ch = makeCharacteristic();
    // noble's HCI Gatt instance of the link
    p.gatt = new EventEmitter();
    p.gatt._mtu = linkMtu;
    p.gatt._characteristics = { fff0: { fff1: { startHandle: 0x0f, valueHandle: 0x10, endHandle: 0x12 } } };
    p._noble = { _bindings: { _gatts: { [p.id]: p.gatt } } };
    p.connectAsync = async options => {
        p.connectOptions.push(options);
        p.state = 'connected';
    };
    p.discoverAllServicesAndCharacteristicsAsync = async () => ({ characteristics: [p.ch] });
    p.disconnectAsync = async () => {
        p.state = 'disconnected';
    };
    return p;
}

// Stands in for the adapter's setTimeout/clearTimeout/delay.
const timers = {
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: timer => clearTimeout(timer),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
};

function makeProxy(peripheral) {
    const sent = [];
    const host = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        timers,
        findPeripheral: async () => peripheral,
        suspendScan: async () => {},
        resumeScan: async () => {},
        send: (instance, command, message) => sent.push({ instance, command, message }),
        onChange: () => {},
    };
    const proxy = new GattProxy(host, { settleMs: 0, releaseDelayMs: 0, maxHoldMs: 0 });
    return { proxy, sent };
}

describe('GATT proxy', () => {
    let peripheral;
    let proxy;
    let sent;

    beforeEach(() => {
        peripheral = makePeripheral();
        ({ proxy, sent } = makeProxy(peripheral));
    });

    afterEach(async () => {
        await proxy.disconnectAll();
    });

    describe('targeted GATT discovery', () => {
        const SERVICE = 'be31230697972ebcc94708eff95544bc';
        const C1 = '0000fff1-0000-1000-8000-00805f9b34fb';
        const C2 = 'fff2';
        const payload = { address: ADDRESS, serviceUuid: SERVICE, characteristicUuids: [C1, C2] };
        let calls;
        let service;
        let c1;
        let c2;
        const rejected = async (promise, pattern) => {
            let error;
            try {
                await promise;
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(pattern);
        };

        beforeEach(() => {
            calls = [];
            c1 = makeCharacteristic();
            c1._serviceUuid = SERVICE;
            c2 = makeCharacteristic();
            c2.uuid = C2;
            c2._serviceUuid = SERVICE;
            service = {
                uuid: SERVICE,
                discoverCharacteristicsAsync: async uuids => {
                    calls.push(['characteristics', uuids]);
                    return [c1, c2];
                },
            };
            peripheral.discoverServicesAsync = async uuids => {
                calls.push(['services', uuids]);
                return [service];
            };
            peripheral.discoverAllServicesAndCharacteristicsAsync = async () => {
                calls.push(['legacy']);
                return { characteristics: [peripheral.ch] };
            };
        });

        it('discovers the exact service then its requested characteristics, without broad discovery', async () => {
            const answer = await proxy.connect(OWNER, payload);
            expect(calls).to.deep.equal([
                ['services', [SERVICE]],
                ['characteristics', ['fff1', '0000fff100001000800000805f9b34fb', C2, '0000fff200001000800000805f9b34fb']],
            ]);
            expect(answer.characteristics.map(c => [c.serviceUuid, c.uuid])).to.deep.equal([
                [SERVICE, 'fff1'], [SERVICE, C2],
            ]);
            await proxy.write(OWNER, { connectionId: answer.connectionId, characteristic: C2, service: SERVICE, data: '01' });
            expect(c1.calls).to.deep.equal([]);
            expect(c2.calls).to.deep.equal([['write', '01', false]]);
        });

        it('supports zero-padded, unpadded and base-UUID forms with the HCI filter', async () => {
            service.uuid = 'ff';
            c1.uuid = 'ab';
            c1._serviceUuid = 'ff';
            service.discoverCharacteristicsAsync = async uuids => {
                calls.push(['characteristics', uuids]);
                // Installed noble HCI uses exact string comparison; it emits unpadded UUIDs.
                return uuids.includes('ab') ? [c1] : [];
            };
            peripheral.discoverServicesAsync = async uuids => {
                calls.push(['services', uuids]);
                return uuids.includes('ff') ? [service] : [];
            };
            const result = await proxy.connect(OWNER, {
                address: ADDRESS,
                serviceUuid: '00ff',
                characteristicUuids: ['000000ab-0000-1000-8000-00805f9b34fb'],
            });
            expect(result.characteristics.map(c => [c.serviceUuid, c.uuid])).to.deep.equal([['00ff', '00ab']]);
            expect(calls[0][1]).to.include.members(['00ff', 'ff', '000000ff00001000800000805f9b34fb']);
            expect(calls[1][1]).to.include.members(['00ab', 'ab', '000000ab00001000800000805f9b34fb']);
        });

        it('rejects duplicate physical services exposed by the raw HCI discovery event', async () => {
            peripheral.discoverServicesAsync = async () => {
                peripheral.emit('servicesDiscovered', peripheral, [
                    { uuid: SERVICE, startHandle: 1, endHandle: 20 },
                    { uuid: SERVICE, startHandle: 21, endHandle: 40 },
                ]);
                return [service]; // Noble's public result deduplicates the UUIDs.
            };
            await rejected(proxy.connect(OWNER, payload), /Ambiguous/);
            expect(peripheral.listenerCount('servicesDiscovered')).to.equal(0);
            expect(proxy.size).to.equal(0);
            expect(peripheral.state).to.equal('disconnected');
        });

        it('can discover all characteristics of a single service when no UUID list is supplied', async () => {
            const result = await proxy.connect(OWNER, { address: ADDRESS, serviceUuid: SERVICE });
            expect(result.characteristics).to.have.length(2);
            expect(calls).to.deep.equal([['services', [SERVICE]], ['characteristics', []]]);
        });

        it('leaves legacy discovery unchanged when no selectors are supplied', async () => {
            const result = await proxy.connect(OWNER, { address: ADDRESS });
            expect(calls).to.deep.equal([['legacy']]);
            expect(result.characteristics.map(c => [c.serviceUuid, c.uuid])).to.deep.equal([['fff0', 'fff1']]);
        });

        it('rejects duplicate or incorrectly associated service and characteristic responses', async () => {
            peripheral.discoverServicesAsync = async () => [service, service];
            await rejected(proxy.connect(OWNER, payload), /Ambiguous/);
            expect(proxy.size).to.equal(0);
            expect(peripheral.state).to.equal('disconnected');
            peripheral.discoverServicesAsync = async () => [{ ...service, uuid: '1800' }];
            await rejected(proxy.connect(OWNER, payload), /incorrectly associated GATT service/);
            peripheral.discoverServicesAsync = async () => [service];
            service.discoverCharacteristicsAsync = async () => [c1, c1, c2];
            await rejected(proxy.connect(OWNER, payload), /Duplicate GATT characteristic/);
            service.discoverCharacteristicsAsync = async () => [c1, { ...c2, _serviceUuid: '1800' }];
            await rejected(proxy.connect(OWNER, payload), /Incorrectly associated GATT characteristic/);
            service.discoverCharacteristicsAsync = async () => [c1, c2, { uuid: '2a00', _serviceUuid: SERVICE }];
            await rejected(proxy.connect(OWNER, payload), /Unexpected GATT characteristic/);
            expect(proxy.size).to.equal(0);
            expect(peripheral.state).to.equal('disconnected');
        });

        it('retries one completed but incomplete response and uses only the final complete result', async () => {
            let attempts = 0;
            service.discoverCharacteristicsAsync = async () => ++attempts === 1 ? [c1] : [c1, c2];
            const result = await proxy.connect(OWNER, payload);
            expect(attempts).to.equal(2);
            expect(result.characteristics.map(c => c.uuid)).to.deep.equal(['fff1', C2]);
        });

        it('fails and disconnects if a required characteristic remains missing after one retry', async () => {
            let attempts = 0;
            service.discoverCharacteristicsAsync = async () => { attempts++; return [c1]; };
            await rejected(proxy.connect(OWNER, payload), /Incomplete targeted GATT discovery/);
            expect(attempts).to.equal(2);
            expect(peripheral.state).to.equal('disconnected');
            expect(proxy.size).to.equal(0);
        });

        it('does not retry outside the original discovery time budget', async () => {
            const now = performance.now;
            let time = 0;
            performance.now = () => time;
            service.discoverCharacteristicsAsync = async () => {
                time += 10_001;
                return [c1];
            };
            try {
                await rejected(proxy.connect(OWNER, payload), /Targeted GATT discovery timeout/);
                expect(calls).to.deep.equal([['services', [SERVICE]]]);
                expect(proxy.size).to.equal(0);
                expect(peripheral.state).to.equal('disconnected');
            } finally {
                performance.now = now;
            }
        });

        it('validates selector types, format, uniqueness and list bounds before connecting', async () => {
            for (const selectors of [
                { characteristicUuids: [C1] }, { serviceUuid: '' }, { serviceUuid: 'f-ff0' },
                { serviceUuid: SERVICE, characteristicUuids: [] },
                { serviceUuid: SERVICE, characteristicUuids: 'fff1' },
                { serviceUuid: SERVICE, characteristicUuids: [C1, 'fff1'] },
                { serviceUuid: SERVICE, characteristicUuids: [null] },
                { serviceUuid: SERVICE, characteristicUuids: Array.from({ length: 33 }, (_, i) => (0x2200 + i).toString(16)) },
            ]) {
                await rejected(proxy.connect(OWNER, { address: ADDRESS, ...selectors }), /Uuid/);
            }
            expect(peripheral.connectOptions).to.deep.equal([]);
            expect(calls).to.deep.equal([]);
        });
    });

    describe('MTU', () => {
        it('reports the MTU of the link and requests noble’s default without `mtu`', async () => {
            const r = await proxy.connect(OWNER, { address: ADDRESS });
            expect(r.mtu).to.equal(247);
            expect(peripheral.connectOptions).to.deep.equal([undefined]);
        });

        it('requests the given MTU, limited to 23…517', async () => {
            await proxy.connect(OWNER, { address: ADDRESS, mtu: 333 });
            await proxy.disconnectAll();
            await proxy.connect(OWNER, { address: ADDRESS, mtu: 1000 });
            await proxy.disconnectAll();
            await proxy.connect(OWNER, { address: ADDRESS, mtu: '10' });
            expect(peripheral.connectOptions).to.deep.equal([{ mtu: 333 }, { mtu: 517 }, { mtu: 23 }]);
        });

        it('rejects an invalid MTU', async () => {
            let error;
            try {
                await proxy.connect(OWNER, { address: ADDRESS, mtu: 'abc' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(/Invalid mtu/);
        });

        it('falls back to 23 when noble does not expose the MTU', async () => {
            peripheral._noble = undefined;
            const r = await proxy.connect(OWNER, { address: ADDRESS });
            expect(r.mtu).to.equal(23);
        });

        it('refuses a write without response that does not fit into the MTU', async () => {
            peripheral.gatt._mtu = 23;
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const base = { connectionId, characteristic: 'fff1', withoutResponse: true };
            await proxy.write(OWNER, { ...base, data: '00'.repeat(20) });
            let error;
            try {
                await proxy.write(OWNER, { ...base, data: '00'.repeat(21) });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.match(/21 bytes do not fit .* max\. 20 bytes/);
            // a write request of that size becomes a long write
            await proxy.write(OWNER, { ...base, withoutResponse: false, data: '00'.repeat(21) });
            expect(peripheral.ch.calls.filter(c => c[0] === 'write')).to.have.length(2);
        });
    });

    describe('ATT errors', () => {
        it('fail the operation at once', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = () => {
                setImmediate(() =>
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x10, code: 0x0d }),
                );
                return new Promise(() => {}); // noble never reports the failed write
            };
            const started = Date.now();
            let error;
            try {
                await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x0d (invalid attribute value length) on fff1');
            expect(Date.now() - started).to.be.below(1000);
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });

        it('of other characteristics are ignored', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.writeResult = () =>
                new Promise(resolve => {
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x12, handle: 0x40, code: 0x03 });
                    setImmediate(resolve);
                });
            await proxy.write(OWNER, { connectionId, characteristic: 'fff1', data: '01' });
            expect(peripheral.gatt.listenerCount('attError')).to.equal(0);
        });
    });

    describe('passive subscribe', () => {
        it('forwards notifications without writing the CCCD', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1', passive: true });
            expect(peripheral.ch.calls).to.deep.equal([]);
            peripheral.ch.emit('data', Buffer.from('0102', 'hex'), true);
            peripheral.ch.emit('data', Buffer.from('ff', 'hex'), false); // a read response
            expect(sent.map(s => s.command)).to.deep.equal(['gattNotify']);
            expect(sent[0].message).to.include({ connectionId, service: 'fff0', characteristic: 'fff1', data: '0102' });

            await proxy.unsubscribe(OWNER, { connectionId, characteristic: 'fff1' });
            expect(peripheral.ch.calls).to.deep.equal([]);
            expect(peripheral.ch.listenerCount('data')).to.equal(0);
        });

        it('a characteristic without CCCD fails a normal subscribe, then works passively', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            peripheral.ch.subscribeAsync = () => {
                setImmediate(() =>
                    peripheral.gatt.emit('attError', ADDRESS, { requestOpcode: 0x08, handle: 0x0f, code: 0x0a }),
                );
                return new Promise(() => {}); // noble never answers
            };
            let error;
            try {
                await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('ATT error 0x0a (attribute not found) on fff1');
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1', passive: true });
            peripheral.ch.emit('data', Buffer.from('01', 'hex'), true);
            expect(sent.filter(s => s.command === 'gattNotify')).to.have.length(1);
        });

        it('a normal subscribe writes the CCCD', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            await proxy.subscribe(OWNER, { connectionId, characteristic: 'fff1' });
            await proxy.unsubscribe(OWNER, { connectionId, characteristic: 'fff1' });
            expect(peripheral.ch.calls).to.deep.equal([['subscribe'], ['unsubscribe']]);
        });
    });

    describe('descriptors', () => {
        it('lists, reads and writes descriptors (discovered once)', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            const base = { connectionId, characteristic: 'fff1' };
            expect(await proxy.descriptors(OWNER, base)).to.deep.equal(['2902', '0101']);
            expect(await proxy.readDescriptor(OWNER, { ...base, descriptor: '0101' })).to.equal('abcd');
            expect(
                await proxy.readDescriptor(OWNER, { ...base, descriptor: '00000101-0000-1000-8000-00805f9b34fb' }),
            ).to.equal('abcd');
            await proxy.writeDescriptor(OWNER, { ...base, descriptor: '2902', data: '0100' });
            expect(peripheral.ch.descriptorList[0].writes).to.deep.equal(['0100']);
            expect(peripheral.ch.calls.filter(c => c[0] === 'discoverDescriptors')).to.have.length(1);
        });

        it('reports an unknown descriptor', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            let error;
            try {
                await proxy.readDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2904' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal(`Descriptor 2904 not found on fff1 of ${ADDRESS}`);
        });

        it('rejects data that is not HEX', async () => {
            const { connectionId } = await proxy.connect(OWNER, { address: ADDRESS });
            let error;
            try {
                await proxy.writeDescriptor(OWNER, { connectionId, characteristic: 'fff1', descriptor: '2902', data: 'x' });
            } catch (e) {
                error = e;
            }
            expect(error?.message).to.equal('data must be a HEX string');
        });
    });
});

describe('normalizeUuid', () => {
    it('pads 16-bit UUIDs that noble reports without leading zeros', () => {
        expect(normalizeUuid('ff')).to.equal('00ff');
        expect(normalizeUuid('101')).to.equal('0101');
        expect(normalizeUuid('FFF1')).to.equal('fff1');
        expect(normalizeUuid('0000FFF1-0000-1000-8000-00805F9B34FB')).to.equal('fff1');
        expect(normalizeUuid('6e400001b5a3f393e0a9e50e24dcca9e')).to.equal('6e400001b5a3f393e0a9e50e24dcca9e');
        expect(normalizeUuid('')).to.equal('');
    });
});

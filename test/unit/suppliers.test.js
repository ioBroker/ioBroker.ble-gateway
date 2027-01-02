// Suppliers (adapters such as esphome or shelly): validation, online/offline, object
// ids, the filter for packets several receivers deliver.
const { expect } = require('chai');
const { packetsOf, parseAdvertisementData } = require('../../build/lib/ad-parser');
const { DuplicateFilter, DUPLICATE_WINDOW_MS } = require('../../build/lib/duplicate-filter');
const {
    parseGatewayAdvertisements,
    supplierObjectId,
    SupplierRegistry,
    SUPPLIER_TIMEOUT_MS,
} = require('../../build/lib/suppliers');

function ad(type, hex) {
    const data = Buffer.from(hex, 'hex');
    return Buffer.concat([Buffer.from([data.length + 1, type]), data]);
}

const ADDRESS = 'a4:c1:38:12:34:56';
const GOVEE = '88ec000341c26400';
const IBEACON = '4c000215494e54454c4c495f524f434b535f48575075f2ff0c';
const item = (extra = {}) => ({ address: ADDRESS, rssi: -67, data: ad(0xff, GOVEE).toString('base64'), ...extra });

describe('ad-parser: several manufacturer data blocks', () => {
    it('makes one packet per block of a Govee H5075, in the order received', () => {
        const name = Buffer.from('GVH5075');
        const r = parseAdvertisementData(
            Buffer.concat([ad(0xff, GOVEE), ad(0x09, name.toString('hex')), ad(0xff, IBEACON)]),
        );
        expect(packetsOf(r)).to.deep.equal([
            { localName: 'GVH5075', manufacturerData: Buffer.from(GOVEE, 'hex') },
            { localName: 'GVH5075', manufacturerData: Buffer.from(IBEACON, 'hex') },
        ]);
    });

    it('adds nothing for a single block', () => {
        const r = parseAdvertisementData(ad(0xff, GOVEE));
        expect(r).to.have.all.keys('manufacturerData');
        expect(packetsOf(r)).to.deep.equal([r]);
        expect(packetsOf({})).to.deep.equal([{}]);
    });
});

describe('gateway:advertisements', () => {
    it('accepts valid items and counts invalid ones', () => {
        const r = parseGatewayAdvertisements({
            gatewayId: 'proxy-og',
            items: [
                item({ address: 'A4-C1-38-12-34-56', addressType: 'unknown' }),
                item({ addressType: 'random', connectable: true }),
                item({ address: 'x' }),
                item({ rssi: '-67' }),
                item({ data: 'no base64' }),
                null,
            ],
        });
        expect(r.rejected).to.equal(4);
        expect(r.advertisements.map(a => [a.address, a.addressType, a.connectable])).to.deep.equal([
            [ADDRESS, 'unknown', undefined],
            [ADDRESS, 'random', true],
        ]);
    });

    for (const [what, payload] of [
        ['no object', 'x'],
        ['no gatewayId', { items: [] }],
        ['a gatewayId with ":"', { gatewayId: 'a:b', items: [] }],
        ['a gatewayId of 65 characters', { gatewayId: 'a'.repeat(65), items: [] }],
        ['no items', { gatewayId: 'a' }],
        ['501 items', { gatewayId: 'a', items: new Array(501).fill(item()) }],
    ]) {
        it(`refuses a message with ${what}`, () => {
            const { response, id } = new SupplierRegistry().receive('esphome.0', payload);
            expect(id).to.equal(undefined);
            expect(response).to.have.all.keys('error', 'code');
            expect(response.code).to.equal('INVALID_PAYLOAD');
            expect(response.error).to.be.a('string').and.not.equal('');
        });
    }
});

describe('SupplierRegistry', () => {
    it('knows a gateway from its first message on', () => {
        const reg = new SupplierRegistry();
        const first = reg.receive('esphome.0', { gatewayId: 'proxy-og', items: [item()] }, 1000);
        expect(first.id).to.equal('esphome.0:proxy-og');
        expect(first.cameOnline).to.equal(true);
        expect(first.response).to.deep.equal({ ok: true, accepted: 1, rejected: 0 });
        expect(reg.receive('esphome.0', { gatewayId: 'proxy-og', items: [] }, 2000).cameOnline).to.equal(false);
        expect(reg.info()).to.deep.equal([
            {
                id: 'esphome.0:proxy-og',
                sender: 'esphome.0',
                gatewayId: 'proxy-og',
                gatt: false,
                maxConnections: 4,
                writeAndSubscribe: false,
                connected: true,
                lastAdvertisement: 1000,
                advertisements: 1,
                duplicates: 0,
            },
        ]);
    });

    it('takes a gateway offline after 60 s without a message; empty items keep it', () => {
        const reg = new SupplierRegistry();
        reg.receive('esphome.0', { gatewayId: 'a', items: [item()] }, 0);
        reg.receive('esphome.0', { gatewayId: 'b', items: [item()] }, 0);
        reg.receive('esphome.0', { gatewayId: 'a', items: [] }, 40000);
        expect(reg.expire(SUPPLIER_TIMEOUT_MS - 1)).to.have.length(0);
        expect(reg.expire(SUPPLIER_TIMEOUT_MS).map(g => g.id)).to.deep.equal(['esphome.0:b']);
        expect(reg.expire(SUPPLIER_TIMEOUT_MS)).to.have.length(0);
        expect(reg.expire(40000 + SUPPLIER_TIMEOUT_MS).map(g => g.id)).to.deep.equal(['esphome.0:a']);
        expect(reg.hasConnected()).to.equal(false);
        expect(reg.receive('esphome.0', { gatewayId: 'b', items: [] }, 200000).cameOnline).to.equal(true);
    });

    it('takes only the gateways of the stopped instance offline', () => {
        const reg = new SupplierRegistry();
        reg.receive('esphome.0', { gatewayId: 'a', items: [] });
        reg.receive('shelly.0', { gatewayId: 'a', items: [] });
        expect(reg.senderGone('esphome.0').map(g => g.id)).to.deep.equal(['esphome.0:a']);
        expect(reg.hasConnected('esphome.0')).to.equal(false);
        expect(reg.hasConnected('shelly.0')).to.equal(true);
    });
});

describe('supplierObjectId', () => {
    it('contains neither "." nor ":"', () => {
        expect(supplierObjectId('esphome.0:proxy-og')).to.equal('esphome_0_proxy-og');
        for (const id of ['esphome.0:a.b', 'esphome.0:a_b', 'esphome.0:.', 'esphome.0:a..b']) {
            expect(supplierObjectId(id)).to.match(/^[A-Za-z0-9_-]+$/);
        }
    });

    it('keeps ids apart that differ only in "." and "_"', () => {
        expect(supplierObjectId('esphome.0:a.b')).to.not.equal(supplierObjectId('esphome.0:a_b'));
    });
});

describe('DuplicateFilter', () => {
    const A = 'esphome.0:a';
    const B = 'shelly.0:b';
    const packet = (...ads) => ({
        address: ADDRESS,
        addressType: 'public',
        rssi: -60,
        ...parseAdvertisementData(Buffer.concat(ads)),
    });
    const P1 = packet(ad(0xff, GOVEE));
    const P2 = packet(ad(0xff, '88ec000341c36400'));
    let filter;
    beforeEach(() => (filter = new DuplicateFilter()));

    it('drops the copy of another receiver, also when packets interleave', () => {
        expect(filter.isDuplicate(P1, A, 0)).to.equal(false);
        expect(filter.isDuplicate(P2, A, 100)).to.equal(false);
        expect(filter.isDuplicate(P1, B, 200)).to.equal(true);
        expect(filter.isDuplicate(P2, B, 300)).to.equal(true);
    });

    it('passes repetitions of the same receiver, other data, other devices and late copies', () => {
        filter.isDuplicate(P1, A, 0);
        expect(filter.isDuplicate(P1, A, 100)).to.equal(false);
        expect(filter.isDuplicate(P2, B, 100)).to.equal(false);
        expect(filter.isDuplicate({ ...P1, address: 'a4:c1:38:00:00:00' }, B, 100)).to.equal(false);
        expect(filter.isDuplicate(P1, B, 100 + DUPLICATE_WINDOW_MS)).to.equal(false);
    });

    it('treats all receivers alike: own controller, apps, other adapters', () => {
        const all = ['local', 'tablet', 'phone', A, B];
        for (const first of all) {
            for (const second of all.filter(r => r !== first)) {
                const f = new DuplicateFilter();
                expect(f.isDuplicate(P1, first, 0), first).to.equal(false);
                expect(f.isDuplicate(P1, second, 100), `${first}, ${second}`).to.equal(true);
            }
        }
    });

    it('recognizes a packet of noble: UUIDs without leading zeros, TX power of the controller', () => {
        const sent = packet(ad(0x03, 'ff00'), ad(0x16, '1a1801'));
        filter.isDuplicate({ ...sent, serviceUuids: ['ff'], txPowerLevel: 127 }, 'local', 0);
        expect(filter.isDuplicate(sent, A, 100)).to.equal(true);
    });

    it('ignores what the receiver measured, not what the device sent', () => {
        const named = packet(ad(0xff, GOVEE), ad(0x09, Buffer.from('GVH5075').toString('hex')));
        filter.isDuplicate(named, A, 0);
        expect(filter.isDuplicate({ ...named, rssi: -90, connectable: true, addressType: 'unknown' }, B, 100)).to.equal(
            true,
        );
        expect(filter.isDuplicate(P1, B, 100)).to.equal(false);
    });

    it('forgets devices whose packets left the window', () => {
        filter.isDuplicate(P1, A, 0);
        filter.prune(DUPLICATE_WINDOW_MS - 1);
        expect(filter.delivered.size).to.equal(1);
        filter.prune(DUPLICATE_WINDOW_MS);
        expect(filter.delivered.size).to.equal(0);
    });
});

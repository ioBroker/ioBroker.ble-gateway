// Remote radios: registration, tokens, and the advertisements they deliver.
const { expect } = require('chai');
const { parseAdvertisementData } = require('../../build/lib/ad-parser');
const {
    RadioRegistry,
    parseRadioAdvertisements,
    normalizeAddress,
    decodeBase64,
    instanceOf,
    MAX_RADIO_ITEMS,
} = require('../../build/lib/radios');

function ad(type, data) {
    return Buffer.concat([Buffer.from([data.length + 1, type]), data]);
}

const RECORD = Buffer.concat([
    ad(0x01, Buffer.from('06', 'hex')),
    ad(0x03, Buffer.from('0f18', 'hex')), // 16 bit service 0x180f
    ad(0x16, Buffer.from('1a18a4c138123456', 'hex')), // service data 0x181a
    ad(0x09, Buffer.from('ATC_123456')),
    ad(0x0a, Buffer.from('f4', 'hex')), // -12 dBm
    ad(0xff, Buffer.from('4c000215', 'hex')),
]);

describe('ad-parser', () => {
    it('reads the AD structures as noble does', () => {
        const r = parseAdvertisementData(RECORD);
        expect(r.localName).to.equal('ATC_123456');
        expect(r.txPowerLevel).to.equal(-12);
        expect(r.serviceUuids).to.deep.equal(['180f']);
        expect(r.serviceData).to.have.length(1);
        expect(r.serviceData[0].uuid).to.equal('181a');
        expect(r.serviceData[0].data.toString('hex')).to.equal('a4c138123456');
        expect(r.manufacturerData.toString('hex')).to.equal('4c000215');
    });

    it('reads 128 bit UUIDs big endian', () => {
        const le = Buffer.from('fb349b5f80000080001000000d18cba2', 'hex');
        const r = parseAdvertisementData(ad(0x07, le));
        expect(r.serviceUuids).to.deep.equal([Buffer.from(le).reverse().toString('hex')]);
    });

    it('stops at a structure of length 0 and at one that does not fit', () => {
        const padded = Buffer.concat([ad(0x09, Buffer.from('A')), Buffer.alloc(20)]);
        expect(parseAdvertisementData(padded).localName).to.equal('A');
        const cut = Buffer.concat([ad(0x09, Buffer.from('B')), Buffer.from([0x05, 0xff, 0x01])]);
        const r = parseAdvertisementData(cut);
        expect(r.localName).to.equal('B');
        expect(r.manufacturerData).to.equal(undefined);
    });

    it('leaves out what the payload does not have', () => {
        expect(parseAdvertisementData(Buffer.alloc(0))).to.deep.equal({});
    });
});

describe('RadioRegistry', () => {
    const HELLO = { id: 'a1b2c3d4e5f6', name: 'Tablet Küche', device: 'samsung SM-X356B', app: 'ioBroker.visu 3.2.0' };

    it('registers a radio and hands out a token', () => {
        const reg = new RadioRegistry();
        const r = reg.register('web.0', 's1-system.adapter.web.0-radio', HELLO, 1000);
        expect(r.isNew).to.equal(true);
        expect(r.radio.name).to.equal('Tablet Küche');
        expect(r.radio.token).to.match(/^[0-9a-f]{32}$/);
        expect(reg.byToken(r.radio.token)).to.equal(r.radio);
        expect(reg.size).to.equal(1);
    });

    it('keeps the token when the same client registers again', () => {
        const reg = new RadioRegistry();
        const first = reg.register('web.0', 's1-system.adapter.web.0-radio', HELLO, 1000);
        const again = reg.register('web.0', 's1-system.adapter.web.0-radio', { ...HELLO, name: 'Flur' }, 5000);
        expect(again.isNew).to.equal(false);
        expect(again.replaced).to.equal(undefined);
        expect(again.radio.token).to.equal(first.radio.token);
        expect(again.radio.lastSeen).to.equal(5000);
        expect(again.radio.name).to.equal('Flur');
    });

    it('replaces the registration of another client with a new token', () => {
        const reg = new RadioRegistry();
        const first = reg.register('web.0', 's1-system.adapter.web.0-radio', HELLO, 1000);
        const second = reg.register('web.0', 's2-system.adapter.web.0-radio', HELLO, 2000);
        expect(second.isNew).to.equal(false);
        expect(second.replaced).to.equal(first.radio);
        expect(second.radio.token).to.not.equal(first.radio.token);
        expect(reg.byToken(first.radio.token)).to.equal(undefined);
        expect(reg.size).to.equal(1);
    });

    it('refuses an invalid id and "local"', () => {
        const reg = new RadioRegistry();
        expect(reg.register('web.0', 's1-system.adapter.web.0-radio', { id: 'a b' })).to.have.property('error');
        expect(reg.register('web.0', 's1-system.adapter.web.0-radio', { id: 'local' })).to.have.property('error');
        expect(reg.register('web.0', 's1-system.adapter.web.0-radio', null)).to.have.property('error');
        expect(reg.register('web.0', '', HELLO)).to.have.property('error');
        expect(reg.size).to.equal(0);
    });

    it('falls back to the id as the name', () => {
        const reg = new RadioRegistry();
        expect(reg.register('web.0', 's1-system.adapter.web.0-radio', { id: 'x1' }).radio.name).to.equal('x1');
    });

    it('removes the radio of an ended subscription', () => {
        const reg = new RadioRegistry();
        reg.register('web.0', 's1-system.adapter.web.0-radio', HELLO);
        reg.register('web.0', 's2-system.adapter.web.0-radio', { id: 'other' });
        expect(reg.removeClient('s9-system.adapter.web.0-radio')).to.equal(undefined);
        expect(reg.removeClient('s1-system.adapter.web.0-radio').id).to.equal('a1b2c3d4e5f6');
        expect(reg.list().map(r => r.id)).to.deep.equal(['other']);
    });

    it('keeps a radio that registered again through another client', () => {
        const reg = new RadioRegistry();
        reg.register('web.0', 's1-system.adapter.web.0-radio', HELLO);
        const second = reg.register('web.0', 's2-system.adapter.web.0-radio', HELLO);
        // the old subscription ends later (its socket closes, its heartbeat runs out)
        expect(reg.removeClient('s1-system.adapter.web.0-radio')).to.equal(undefined);
        expect(reg.byToken(second.radio.token)).to.equal(second.radio);
    });

    it('lists radios without their tokens', () => {
        const reg = new RadioRegistry();
        reg.register('web.0', 's1-system.adapter.web.0-radio', HELLO, 1000);
        const info = reg.info();
        expect(info).to.have.length(1);
        expect(info[0]).to.not.have.property('token');
        expect(info[0]).to.not.have.property('clientId');
        expect(info[0].via).to.equal('web.0');
    });
});

describe('parseRadioAdvertisements', () => {
    const item = { address: 'A4:C1:38:12:34:56', rssi: -67, addressType: 'public', connectable: false };

    it('converts the items into advertisements', () => {
        const r = parseRadioAdvertisements({ token: 't', items: [{ ...item, data: RECORD.toString('base64') }] });
        expect(r.token).to.equal('t');
        expect(r.rejected).to.equal(0);
        expect(r.advertisements).to.have.length(1);
        const adv = r.advertisements[0];
        expect(adv.address).to.equal('a4:c1:38:12:34:56');
        expect(adv.addressType).to.equal('public');
        expect(adv.rssi).to.equal(-67);
        expect(adv.connectable).to.equal(false);
        expect(adv.localName).to.equal('ATC_123456');
        expect(adv.serviceData[0].uuid).to.equal('181a');
    });

    it('counts invalid items and skips them', () => {
        const r = parseRadioAdvertisements({
            token: 't',
            items: [
                { ...item, data: RECORD.toString('base64') },
                { ...item, address: 'nonsense', data: RECORD.toString('base64') },
                { ...item, rssi: 'x', data: RECORD.toString('base64') },
                { ...item, data: 'not base64!' },
                null,
            ],
        });
        expect(r.advertisements).to.have.length(1);
        expect(r.rejected).to.equal(4);
    });

    it('takes an unknown address type as "unknown" and leaves connectable out when not sent', () => {
        const r = parseRadioAdvertisements({
            token: 't',
            items: [{ address: 'a4c138123456', rssi: -50.4, addressType: 'x', data: '' }],
        });
        const adv = r.advertisements[0];
        expect(adv.address).to.equal('a4:c1:38:12:34:56');
        expect(adv.addressType).to.equal('unknown');
        expect(adv.rssi).to.equal(-50);
        expect(adv).to.not.have.property('connectable');
    });

    it('refuses a message without token as unregistered', () => {
        expect(parseRadioAdvertisements({ items: [] })).to.deep.include({ code: 'UNREGISTERED' });
    });

    it('refuses a message that is not one', () => {
        expect(parseRadioAdvertisements(null)).to.deep.include({ code: 'INVALID_PAYLOAD' });
        expect(parseRadioAdvertisements({ token: 't', items: 'x' })).to.deep.include({ code: 'INVALID_PAYLOAD' });
        const many = new Array(MAX_RADIO_ITEMS + 1).fill({ ...item, data: '' });
        expect(parseRadioAdvertisements({ token: 't', items: many })).to.deep.include({ code: 'INVALID_PAYLOAD' });
    });
});

describe('radio helpers', () => {
    it('normalizes addresses', () => {
        expect(normalizeAddress('A4-C1-38-12-34-56')).to.equal('a4:c1:38:12:34:56');
        expect(normalizeAddress('a4:c1:38:12:34')).to.equal(undefined);
        expect(normalizeAddress(5)).to.equal(undefined);
    });

    it('decodes base64 strictly', () => {
        expect(decodeBase64('AQID').toString('hex')).to.equal('010203');
        expect(decodeBase64('AQI')).to.equal(undefined);
        expect(decodeBase64('A'.repeat(4000))).to.equal(undefined);
    });

    it('names the instance of a message', () => {
        expect(instanceOf('system.adapter.web.0')).to.equal('web.0');
        expect(instanceOf('web.1')).to.equal('web.1');
        expect(instanceOf(undefined)).to.equal('');
    });
});

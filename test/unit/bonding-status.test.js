const { expect } = require('chai');
const { bondingStatus } = require('../../build/lib/bonding-status');

describe('local BlueZ bonding status', () => {
    it('reads only the exact selected controller and address', async () => {
        let path;
        const result = await bondingStatus(2, 'aa:bb:cc:dd:ee:ff', async p => {
            path = p;
            return 'v b true\nv b false\n';
        });
        expect(path).to.equal('/org/bluez/hci2/dev_AA_BB_CC_DD_EE_FF');
        expect(result).to.deep.equal({ ok: true, paired: true, bonded: false });
    });
    it('rejects invalid addresses and unresolved controllers without querying the system', async () => {
        const query = () => { throw new Error('must not query'); };
        expect((await bondingStatus(0, 'bad address', query)).code).to.equal('INVALID_ADDRESS');
        expect((await bondingStatus(-1, 'aa:bb:cc:dd:ee:ff', query)).code).to.equal('BONDING_UNAVAILABLE');
    });
    it('does not interpret missing BlueZ or unknown device as not bonded', async () => {
        for (const get of [async () => { throw new Error('unknown device'); }, async () => 'v b false\n']) {
            expect((await bondingStatus(0, 'aa:bb:cc:dd:ee:ff', get)).code).to.equal('BONDING_UNAVAILABLE');
        }
    });
    it('reports explicit negative status only on a successful query', async () => {
        expect(await bondingStatus(0, 'aa:bb:cc:dd:ee:ff', async () => 'v b false\nv b false\n'))
            .to.deep.equal({ok: true, paired: false, bonded: false});
    });
});

// Subscriptions while their subscribe is set up: unsubscribed, replaced, failed.
const { expect } = require('chai');
const { SubscriptionTable } = require('../../build/lib/subscription-table');

describe('SubscriptionTable', () => {
    let entries;
    let table;

    beforeEach(() => {
        entries = new Map();
        table = new SubscriptionTable(entries);
    });

    it('registers a subscription before its setup is done', () => {
        const entry = { id: 1 };
        const setup = table.begin('k', entry);
        expect(entries.get('k')).to.equal(entry);
        expect(setup.isCurrent()).to.equal(true);
    });

    it('removes a subscription whose setup failed', () => {
        table.begin('k', { id: 1 }).fail();
        expect(entries.has('k')).to.equal(false);
    });

    it('sees an unsubscribe and a replacement during the setup', () => {
        const first = table.begin('k', { id: 1 });
        entries.delete('k');
        expect(first.isCurrent()).to.equal(false);
        const second = table.begin('k', { id: 2 });
        const third = table.begin('k', { id: 3 });
        expect(second.isCurrent()).to.equal(false);
        expect(third.isCurrent()).to.equal(true);
    });

    it('puts back a complete subscription when the one that replaced it fails', () => {
        const complete = { id: 1 };
        table.begin('k', complete).complete();
        table.begin('k', { id: 2 }).fail();
        expect(entries.get('k')).to.equal(complete);
    });

    it('does not put back a subscription whose setup did not finish', () => {
        const first = table.begin('k', { id: 1 });
        table.begin('k', { id: 2 }).fail();
        expect(entries.has('k')).to.equal(false);
        expect(first.isCurrent()).to.equal(false);
    });

    it('leaves the newer subscription alone when a replaced one fails', () => {
        const first = table.begin('k', { id: 1 });
        const second = { id: 2 };
        table.begin('k', second);
        first.fail();
        expect(entries.get('k')).to.equal(second);
    });
});

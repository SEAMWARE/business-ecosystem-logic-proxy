import { describe, expect, it } from 'vitest';
import { isOwnedOnlyBy, isRelatedAs, partiesInRole, partyIdsInRole } from './related-party';

const parties = [
    { id: 'urn:org:1', role: 'Seller' },
    { id: 'urn:org:2', role: 'customer' },
    { id: 'urn:org:3', role: 'SELLER' },
    { role: 'seller' },
    { id: 'urn:org:4' },
    'not a party',
    null
];

describe('partiesInRole', () => {
    it('keeps the parties in the role, whatever its case', () => {
        expect(partiesInRole(parties, 'seller')).toEqual([
            { id: 'urn:org:1', role: 'Seller' },
            { id: 'urn:org:3', role: 'SELLER' },
            { role: 'seller' }
        ]);
    });

    it('has none when there is no list, or no party in the role', () => {
        expect(partiesInRole(undefined, 'seller')).toEqual([]);
        expect(partiesInRole({ role: 'seller' }, 'seller')).toEqual([]);
        expect(partiesInRole(parties, 'admin')).toEqual([]);
    });
});

describe('partyIdsInRole', () => {
    it('gives the ids of the parties in the role, and skips the ones without one', () => {
        expect(partyIdsInRole(parties, 'seller')).toEqual(['urn:org:1', 'urn:org:3']);
        expect(partyIdsInRole(parties, 'customer')).toEqual(['urn:org:2']);
    });
});

describe('isRelatedAs and isOwnedOnlyBy', () => {
    it('look at the id and the role of the party', () => {
        const resource = { relatedParty: [{ id: 'urn:org:1', role: 'Seller' }] };
        expect(isRelatedAs(resource, 'urn:org:1', 'seller')).toBe(true);
        expect(isRelatedAs(resource, 'urn:org:1', 'customer')).toBe(false);
        expect(isRelatedAs(resource, 'urn:org:2', 'seller')).toBe(false);
        expect(isOwnedOnlyBy(resource, 'urn:org:1', 'seller')).toBe(true);
        expect(
            isOwnedOnlyBy(
                { relatedParty: [...resource.relatedParty, { id: 'urn:org:2', role: 'customer' }] },
                'urn:org:1',
                'seller'
            )
        ).toBe(false);
    });
});

import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { TmfProxy } from '../tmf/tmf-proxy';
import { RemoteContractManagerResolver } from './remote-contract-manager';

const PARTY = 'urn:ngsi-ld:organization:6d1f0c3e-6e1c-4a5b-9a3a-0c5e3f6a7b8c';

const resolverWith = (answer: {
    status: number;
    body: unknown;
}): { resolver: RemoteContractManagerResolver; send: ReturnType<typeof vi.fn> } => {
    const send = vi.fn().mockResolvedValue({ status: answer.status, body: JSON.stringify(answer.body) });
    return { resolver: new RemoteContractManagerResolver({ send } as unknown as TmfProxy), send };
};
const request = (partyId?: string): Request => ({ user: { partyId } }) as unknown as Request;
const organization = (value: unknown) => ({
    status: 200,
    body: {
        partyCharacteristic: [
            { name: 'country', value: 'ES' },
            { name: 'contractManagement', value }
        ]
    }
});

describe('RemoteContractManagerResolver', () => {
    it('reads the contract management from the organisation of the caller, never from the request', async () => {
        const { resolver, send } = resolverWith(
            organization({
                address: ' https://cm.central.example ',
                clientId: 'did:web:acme',
                scope: ['a', 'a', ' b ']
            })
        );
        expect(await resolver.of(request(PARTY))).toEqual({
            address: 'https://cm.central.example',
            clientId: 'did:web:acme',
            scope: ['a', 'b']
        });
        expect(send.mock.calls[0]?.[1]).toMatchObject({
            upstream: 'tmforum.party',
            path: `/organization/${encodeURIComponent(PARTY)}`
        });
    });

    it('has none when the caller has no party, is not an organisation, or the organisation has not set one', async () => {
        expect(await resolverWith(organization({})).resolver.of(request(undefined))).toBeUndefined();
        expect(await resolverWith({ status: 404, body: {} }).resolver.of(request(PARTY))).toBeUndefined();
        expect(
            await resolverWith({ status: 200, body: { partyCharacteristic: [] } }).resolver.of(request(PARTY))
        ).toBeUndefined();
        expect(
            await resolverWith(organization({ address: '', clientId: '', scope: [] })).resolver.of(request(PARTY))
        ).toBeUndefined();
    });

    it('answers 400 to one that is incomplete or is not https', async () => {
        for (const value of [
            { address: 'https://cm.example' },
            { address: 'https://cm.example', clientId: 'x', scope: [] },
            { address: 'http://cm.example', clientId: 'x', scope: ['a'] },
            { address: 'not a url', clientId: 'x', scope: ['a'] }
        ]) {
            await expect(
                resolverWith(organization(value)).resolver.of(request(PARTY)),
                JSON.stringify(value)
            ).rejects.toMatchObject({ status: 400 });
        }
    });

    it('does not go on at this marketplace when the organisation cannot be read (502)', async () => {
        await expect(resolverWith({ status: 500, body: {} }).resolver.of(request(PARTY))).rejects.toMatchObject({
            status: 502
        });
    });
});

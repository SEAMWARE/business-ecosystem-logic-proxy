import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { ForbiddenError } from '../../common/domain-error';
import type { AppConfigService } from '../../config/app-config.service';
import type { FileGuards } from '../../files/file-guards';
import type { OwnedResources } from '../owned-resources';
import type { SellerParties } from '../seller-parties';
import type { TmfProxy } from '../tmf-proxy';
import type { ChargingAssets } from '../charging-assets';
import type { DiscardHooks } from '../discard-hooks';
import type { PriceReferences } from './price-references';
import { removedCharacteristicIds } from './product-rules';
import { ProductSpecifications } from './product-specifications';

type Validation = { assertValid: (req: Request, product: object, previous: unknown[] | null) => Promise<void> };

const setup = () => {
    const checkProductSpecFiles = vi.fn().mockResolvedValue(undefined);
    const specifications = new ProductSpecifications(
        {} as TmfProxy,
        {} as OwnedResources,
        {} as AppConfigService,
        {} as SellerParties,
        {} as ChargingAssets,
        {} as PriceReferences,
        { checkProductSpecFiles } as unknown as FileGuards,
        {} as DiscardHooks
    ) as unknown as Validation;
    return { specifications, checkProductSpecFiles, req: { user: { partyId: 'p-ana' } } as unknown as Request };
};

describe('ProductSpecifications: the files that its access policy names', () => {
    it('checks them against the party that makes the product, on a create and on a change', async () => {
        const { specifications, checkProductSpecFiles, req } = setup();
        const product = { name: 'dataset' };
        await specifications.assertValid(req, product, null);
        expect(checkProductSpecFiles).toHaveBeenCalledWith(product, 'p-ana');
    });

    it("refuses the product when the policy grants a file that is not the seller's", async () => {
        const { specifications, checkProductSpecFiles, req } = setup();
        checkProductSpecFiles.mockRejectedValue(
            new ForbiddenError('The access policy grants access to the file f-1, which is not one of your files')
        );
        await expect(specifications.assertValid(req, {}, null)).rejects.toBeInstanceOf(ForbiddenError);
    });
});

describe('ProductSpecifications: where its policies are installed', () => {
    const FILE = '/private/0f1e2d3c-4b5a-4c6d-8e7f-9a0b1c2d3e4f';
    const policy = (path: string) => ({
        name: 'policy',
        valueType: 'authorizationPolicy',
        productSpecCharacteristicValue: [
            { value: { 'odrl:permission': { 'odrl:target': { 'odrl:refinement': [{ 'odrl:rightOperand': path }] } } } }
        ]
    });
    const targets = (product: { productSpecCharacteristic?: unknown[] }) =>
        (product.productSpecCharacteristic ?? []).filter(
            (one) => (one as { valueType?: string }).valueType === 'contractManagementTarget'
        );

    it('asks for its own PAP when the policy grants a file of the file service', async () => {
        const { specifications, req } = setup();
        const product = { productSpecCharacteristic: [policy(FILE)] };
        await specifications.assertValid(req, product, null);
        expect(targets(product)).toEqual([
            {
                name: 'Contract management target',
                valueType: 'contractManagementTarget',
                productSpecCharacteristicValue: [{ isDefault: true, value: 'local' }]
            }
        ]);
    });

    it('says nothing when the policy grants an address of the seller', async () => {
        const { specifications, req } = setup();
        const product = { productSpecCharacteristic: [policy('/datasets/mine')] };
        await specifications.assertValid(req, product, null);
        expect(targets(product)).toEqual([]);
    });

    it('does not take what the seller says about it: it is dropped, and kept only when the rule applies', async () => {
        const { specifications, req } = setup();
        const own = {
            name: 'x',
            valueType: 'contractManagementTarget',
            productSpecCharacteristicValue: [{ value: 'remote' }]
        };
        const product = { productSpecCharacteristic: [policy('/datasets/mine'), own] };
        await specifications.assertValid(req, product, null);
        expect(targets(product)).toEqual([]);
        const files = { productSpecCharacteristic: [policy(FILE), own] };
        await specifications.assertValid(req, files, null);
        expect(targets(files)).toHaveLength(1);
        expect(
            (targets(files)[0] as { productSpecCharacteristicValue: unknown[] }).productSpecCharacteristicValue
        ).toEqual([{ isDefault: true, value: 'local' }]);
    });

    it('leaves the product alone when the changes send no characteristics', async () => {
        const { specifications, req } = setup();
        const product = { name: 'renamed' };
        await specifications.assertValid(req, product, []);
        expect(product).toEqual({ name: 'renamed' });
    });

    it('is not a characteristic that the seller removes by leaving it out of what they send', () => {
        const current = {
            productSpecCharacteristic: [
                { id: 't', valueType: 'contractManagementTarget' },
                { id: 'c', name: 'other' }
            ]
        };
        expect(removedCharacteristicIds(current, { productSpecCharacteristic: [] })).toEqual(['c']);
    });
});

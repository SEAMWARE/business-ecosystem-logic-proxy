import { describe, expect, it, vi } from 'vitest';
import { DiscardHooks } from '../tmf/discard-hooks';
import { ComplianceCleanup } from './compliance-cleanup';
import type { ComplianceValidations } from './compliance-validations';

const setup = () => {
    const release = vi.fn(async (_specId: string) => true);
    const hooks = new DiscardHooks();
    new ComplianceCleanup(hooks, { release } as unknown as ComplianceValidations).onModuleInit();
    return { hooks, release };
};

describe('ComplianceCleanup', () => {
    it('closes the validation of a product specification that was deleted, and of nothing else', async () => {
        const { hooks, release } = setup();
        await hooks.run('productSpecification', 'ps-1');
        expect(release).toHaveBeenCalledExactlyOnceWith('ps-1');

        release.mockClear();
        await hooks.run('resourceSpecification', 'r-1');
        await hooks.run('catalog', 'c-1');
        expect(release).not.toHaveBeenCalled();
    });

    it('does not make the delete fail when the validation cannot be closed', async () => {
        const { hooks, release } = setup();
        release.mockRejectedValue(new Error('database down'));
        await expect(hooks.run('productSpecification', 'ps-1')).resolves.toBeUndefined();
    });
});

describe('DiscardHooks', () => {
    it('calls every step of a collection in the order they asked, and goes on when one fails', async () => {
        const hooks = new DiscardHooks();
        const calls: string[] = [];
        hooks.on('productSpecification', async () => {
            calls.push('first');
            throw new Error('fails');
        });
        hooks.on('productSpecification', async (id) => {
            calls.push(`second ${id}`);
        });
        await hooks.run('productSpecification', 'ps-1');
        expect(calls).toEqual(['first', 'second ps-1']);
    });
});

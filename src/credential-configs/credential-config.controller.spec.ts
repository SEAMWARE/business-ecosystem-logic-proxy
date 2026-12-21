import { PATH_METADATA } from '@nestjs/common/constants';
import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { NotFoundError } from '../common/domain-error';
import { REQUIRED_FEATURE } from '../features/require-feature';
import { Page } from '../persistence/page';
import type { AppConfigService } from '../config/app-config.service';
import { CredentialConfigController } from './credential-config.controller';
import type { CredentialConfigService } from './credential-config.service';

const setup = () => {
    const templates = {
        list: vi.fn().mockResolvedValue(new Page([{ id: 'x' }], 7)),
        types: vi.fn().mockResolvedValue(['A']),
        get: vi.fn().mockResolvedValue({ id: 'x' }),
        create: vi.fn().mockResolvedValue({ id: 'x' }),
        replace: vi.fn().mockResolvedValue({ id: 'x' }),
        remove: vi.fn().mockResolvedValue(undefined)
    };
    return {
        templates,
        controller: new CredentialConfigController(
            templates as unknown as CredentialConfigService,
            {
                auth: { roles: { admin: 'admin' } }
            } as unknown as AppConfigService
        )
    };
};
const as = (id: string): Request => ({ user: { id, roles: [] } }) as unknown as Request;
const json = (value: unknown): string => JSON.stringify(value);

describe('CredentialConfigController', () => {
    it('acts for whoever the request is made as: the organisation when the user acts for one', async () => {
        const { controller, templates } = setup();

        await controller.list(as('org-acme'), {});
        await controller.types(as('org-acme'));
        await controller.get(as('org-acme'), 'abc');
        await controller.remove(as('u-ana'), 'abc');

        expect(templates.list).toHaveBeenCalledWith({ ownerId: 'org-acme', admin: false }, expect.anything());
        expect(templates.types).toHaveBeenCalledWith({ ownerId: 'org-acme', admin: false });
        expect(templates.get).toHaveBeenCalledWith({ ownerId: 'org-acme', admin: false }, 'abc');
        expect(templates.remove).toHaveBeenCalledWith({ ownerId: 'u-ana', admin: false }, 'abc');
    });

    it('lists one page: the items and how many there are in all, which the interceptor sends as X-Total-Count', async () => {
        const { controller } = setup();

        const page = await controller.list(as('org-acme'), {});

        expect(page).toBeInstanceOf(Page);
        expect(page.items).toEqual([{ id: 'x' }]);
        expect(page.total).toBe(7);
    });

    it('asks for 20 from the start, the last saved first, when the client says nothing', async () => {
        const { controller, templates } = setup();

        await controller.list(as('org-acme'), {});

        expect(templates.list).toHaveBeenCalledWith(
            { ownerId: 'org-acme', admin: false },
            {
                limit: 20,
                offset: 0,
                sort: { field: 'updatedAt', direction: 'desc' }
            }
        );
    });

    it('reads limit, offset, sort (with - to go down) and the kind of credential, and ignores what else comes', async () => {
        const { controller, templates } = setup();

        await controller.list(as('org-acme'), {
            limit: '50',
            offset: '100',
            sort: '-credentialsType',
            credentialsType: 'Operator',
            other: 'x'
        });

        expect(templates.list).toHaveBeenCalledWith(
            { ownerId: 'org-acme', admin: false },
            {
                limit: 50,
                offset: 100,
                sort: { field: 'credentialsType', direction: 'desc' },
                credentialsType: 'Operator'
            }
        );
    });

    it('refuses with a 400 a query that is not valid, and does not ask the service', async () => {
        const { controller, templates } = setup();
        const queries = [
            { limit: '0' },
            { limit: '201' },
            { limit: 'many' },
            { limit: '2.5' },
            { offset: '-1' },
            { sort: 'password' },
            { sort: '-ownerId' },
            { sort: '' },
            { credentialsType: 'x'.repeat(201) },
            { credentialsType: ['a', 'b'] },
            { sort: { $ne: 1 } }
        ];

        for (const query of queries) {
            await expect(controller.list(as('org-acme'), query), JSON.stringify(query)).rejects.toMatchObject({
                status: 400,
                message: 'Validation failed'
            });
        }
        expect(templates.list).not.toHaveBeenCalled();
    });

    it('makes and replaces from what is valid, trimmed, and keeps nothing else that is sent (the owner above all)', async () => {
        const { controller, templates } = setup();
        const config = { credentialsType: 'T', claims: [] };

        await controller.create(
            as('org-acme'),
            json({ name: '  Operator ', description: '', config, ownerId: 'forged', version: 9 })
        );
        await controller.replace(as('org-acme'), 'abc', json({ name: 'B', description: ' d ', config }));

        expect(templates.create).toHaveBeenCalledWith(
            { ownerId: 'org-acme', admin: false },
            { name: 'Operator', config }
        );
        expect(templates.replace).toHaveBeenCalledWith({ ownerId: 'org-acme', admin: false }, 'abc', {
            name: 'B',
            description: 'd',
            config
        });
    });

    it('refuses with a 400 what is not valid, and does not call the service', async () => {
        const { controller, templates } = setup();
        const config = { credentialsType: 'T' };
        const bodies = [
            {},
            { name: 'A' },
            { config },
            { name: '', config },
            { name: '   ', config },
            { name: 'x'.repeat(101), config },
            { name: 'A', description: 'x'.repeat(501), config },
            { name: 'A', config: [] },
            { name: 'A', config: 'text' },
            { name: 'A', config: null },
            { name: 'A', config: { credentialsType: 'T', big: 'x'.repeat(100_001) } }
        ];

        for (const body of bodies) {
            await expect(controller.create(as('org-acme'), json(body)), json(body).slice(0, 80)).rejects.toMatchObject({
                status: 400,
                message: 'Validation failed'
            });
        }
        expect(templates.create).not.toHaveBeenCalled();
    });

    it('asks of a configuration at least what kind of credential it is for, whether it is made or replaced', async () => {
        const { controller, templates } = setup();
        const configs = [
            {},
            { claims: [] },
            { credentialsType: '' },
            { credentialsType: '   ' },
            { credentialsType: 7 },
            { credentialsType: null },
            { credentialsType: ['A'] },
            { credentialsType: { name: 'A' } },
            { credentialsType: 'x'.repeat(201) }
        ];

        for (const config of configs) {
            const body = json({ name: 'A', config });
            await expect(controller.create(as('org-acme'), body), json(config)).rejects.toMatchObject({ status: 400 });
            await expect(controller.replace(as('org-acme'), 'abc', body), json(config)).rejects.toMatchObject({
                status: 400
            });
        }
        expect(templates.create).not.toHaveBeenCalled();
        expect(templates.replace).not.toHaveBeenCalled();
    });

    it("asks nothing else of the configuration: the rest is the seller's, as long as it is a JSON object", async () => {
        const { controller, templates } = setup();
        const config = { credentialsType: ' OperatorCredential ', anything: { goes: [1, 'two', null] } };

        await controller.create(as('org-acme'), json({ name: 'A', config }));

        expect(templates.create).toHaveBeenCalledWith({ ownerId: 'org-acme', admin: false }, { name: 'A', config });
    });

    it('is at /credentialConfigs and only while the feature is on', () => {
        expect(Reflect.getMetadata(PATH_METADATA, CredentialConfigController)).toBe('credentialConfigs');
        expect(Reflect.getMetadata(REQUIRED_FEATURE, CredentialConfigController)).toBe('credentialTemplates');
    });

    it('closes everything else under it', () => {
        expect(() => setup().controller.closed()).toThrow(NotFoundError);
    });
});

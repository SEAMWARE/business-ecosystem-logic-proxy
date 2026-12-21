import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthModule } from '../auth/auth.module';
import { createApp } from '../bootstrap';
import { DomainError } from '../common/domain-error';
import { AppConfigModule } from '../config/app-config.module';
import {
    ContractManagerClient,
    type CmTemplate,
    type RemoteContractManager
} from '../contract-manager/contract-manager.client';
import { RemoteContractManagerResolver } from '../contract-manager/remote-contract-manager';
import { FeatureGuard } from '../features/feature.guard';
import { LoggingModule } from '../logging/logging.module';
import { FakeFeaturesModule, featuresOn } from '../testing/fake-features';
import { AS_ADMIN, AS_SELLER, LOGGED_IN, useFakeLogin } from '../testing/fake-login';
import { PolicyTemplateController } from './policy-template.controller';
import { PolicyTemplateService } from './policy-template.service';
import { PolicyValidationService } from './policy-validation.service';

const REMOTE: RemoteContractManager = {
    address: 'https://cm.central.example',
    clientId: 'did:web:acme',
    scope: ['templates']
};

const contractManager = {
    listTemplates: vi.fn(),
    getTemplate: vi.fn(),
    createTemplate: vi.fn(),
    replaceTemplate: vi.fn(),
    removeTemplate: vi.fn(),
    getMappings: vi.fn(),
    validate: vi.fn()
};
const remotes = { of: vi.fn() };

/** The route as `PolicyTemplatesModule` has it, with the contract manager faked. */
@Module({
    controllers: [PolicyTemplateController],
    providers: [
        PolicyTemplateService,
        PolicyValidationService,
        { provide: ContractManagerClient, useValue: contractManager },
        { provide: RemoteContractManagerResolver, useValue: remotes },
        { provide: APP_GUARD, useClass: FeatureGuard }
    ]
})
class FakePolicyTemplatesModule {}

@Module({ imports: [AppConfigModule, LoggingModule, AuthModule, FakeFeaturesModule, FakePolicyTemplatesModule] })
class Root {}

const POLICY = {
    '@context': { odrl: 'http://www.w3.org/ns/odrl/2/' },
    '@type': 'odrl:Policy',
    'odrl:permission': { 'odrl:action': { '@id': 'odrl:read' } }
};
const template = (id: string, extra: Partial<CmTemplate> = {}): CmTemplate => ({
    id,
    name: `Template ${id}`,
    odrl: POLICY,
    placeholders: [],
    ...extra
});
const JSON_HEADERS = { 'content-type': 'application/json' };

let app: NestExpressApplication;
let url: string;

const call = (
    method: string,
    path: string,
    headers: Record<string, string> = AS_SELLER,
    body?: unknown
): Promise<Response> =>
    fetch(`${url}/policyTemplates${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, ...JSON_HEADERS },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

beforeAll(async () => {
    app = await createApp(Root);
    useFakeLogin(app);
    await app.listen(0);
    url = await app.getUrl();
});
afterAll(() => app.close());
beforeEach(() => {
    featuresOn.clear();
    featuresOn.add('policyTemplates');
    Object.values(contractManager).forEach((one) => one.mockReset());
    remotes.of.mockReset().mockResolvedValue(undefined);
});

describe('/policyTemplates', () => {
    it('does not exist while the feature is off, and asks nothing of the contract manager', async () => {
        featuresOn.clear();
        for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
            const res = await call(
                method,
                method === 'POST' || method === 'GET' ? '' : '/x',
                AS_ADMIN,
                method === 'GET' ? undefined : {}
            );
            expect(res.status, method).toBe(404);
        }
        expect(contractManager.listTemplates).not.toHaveBeenCalled();
    });

    it('is private', async () => {
        expect((await call('GET', '', {})).status).toBe(401);
    });

    it('is not for a buyer, who reads nothing and asks nothing of the contract manager', async () => {
        expect((await call('GET', '', LOGGED_IN)).status).toBe(403);
        expect((await call('GET', '/a', LOGGED_IN)).status).toBe(403);
        expect(contractManager.listTemplates).not.toHaveBeenCalled();
        expect(contractManager.getTemplate).not.toHaveBeenCalled();
    });

    describe('mappings and validation of the policy editor', () => {
        const VALIDATION = {
            policy: POLICY,
            testRequest: { method: 'GET', host: 'api.example.com', path: '/x', protocol: 'https' }
        };

        it('are not for a buyer, and ask nothing of the contract manager', async () => {
            expect((await call('GET', '/mappings', LOGGED_IN)).status).toBe(403);
            expect((await call('POST', '/validate', LOGGED_IN, VALIDATION)).status).toBe(403);
            expect(contractManager.getMappings).not.toHaveBeenCalled();
            expect(contractManager.validate).not.toHaveBeenCalled();
        });

        it('give the mappings as they are, to a seller, and are not taken for a template', async () => {
            contractManager.getMappings.mockResolvedValue({ actions: [{ name: 'odrl:read' }] });
            const res = await call('GET', '/mappings');
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ actions: [{ name: 'odrl:read' }] });
            expect(contractManager.getMappings).toHaveBeenCalledWith(undefined);
            expect(contractManager.getTemplate).not.toHaveBeenCalled();
        });

        it('give the mappings and validate at this contract manager when `local` is asked, whatever remote the organisation has', async () => {
            remotes.of.mockResolvedValue(REMOTE);
            contractManager.getMappings.mockResolvedValue({});
            contractManager.validate.mockResolvedValue({ allow: false });
            await call('GET', '/mappings?local=true');
            await call('POST', '/validate?local=true', AS_SELLER, VALIDATION);
            expect(contractManager.getMappings).toHaveBeenCalledWith(undefined);
            expect(contractManager.validate).toHaveBeenCalledWith(VALIDATION, undefined);
            expect(remotes.of).not.toHaveBeenCalled();
        });

        it('validate a policy and answer what the contract manager says, also when it is not allowed (200)', async () => {
            contractManager.validate.mockResolvedValue({ allow: false, explanation: ['no permission matches'] });
            const res = await call('POST', '/validate', AS_SELLER, VALIDATION);
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ allow: false, explanation: ['no permission matches'] });
            expect(contractManager.validate).toHaveBeenCalledWith(VALIDATION, undefined);
        });

        it('pass only what the PAP takes, and ask for a policy, and a test request or a json input but not both', async () => {
            contractManager.validate.mockResolvedValue({ allow: true });
            await call('POST', '/validate', AS_SELLER, {
                ...VALIDATION,
                contractManagement: { address: 'https://evil.example' }
            });
            expect(contractManager.validate).toHaveBeenCalledWith(VALIDATION, undefined);
            expect((await call('POST', '/validate', AS_SELLER, { testRequest: {} })).status).toBe(400);
            expect(
                (await call('POST', '/validate', AS_SELLER, { ...VALIDATION, jsonInput: { payload: {} } })).status
            ).toBe(400);
            expect(
                (await call('POST', '/validate', AS_SELLER, { policy: POLICY, testRequest: { method: 'TRACE' } }))
                    .status
            ).toBe(400);
            expect(contractManager.validate).toHaveBeenCalledTimes(1);
        });

        it('refuse a validation that is too long before it reaches the contract manager (413)', async () => {
            const long = { policy: { ...POLICY, 'odrl:note': 'x'.repeat(200_001) } };
            expect((await call('POST', '/validate', AS_SELLER, long)).status).toBe(413);
            expect(contractManager.validate).not.toHaveBeenCalled();
        });

        it('go to the contract management of the organisation, when it has one', async () => {
            remotes.of.mockResolvedValue(REMOTE);
            contractManager.getMappings.mockResolvedValue({});
            contractManager.validate.mockResolvedValue({ allow: true });
            await call('GET', '/mappings');
            await call('POST', '/validate', AS_SELLER, VALIDATION);
            expect(contractManager.getMappings).toHaveBeenCalledWith(REMOTE);
            expect(contractManager.validate).toHaveBeenCalledWith(VALIDATION, REMOTE);
        });

        it('tell the client what is its fault (400) and what is the contract manager’s (502)', async () => {
            contractManager.validate.mockRejectedValue(new DomainError('The policy cannot be translated', 400));
            expect((await call('POST', '/validate', AS_SELLER, VALIDATION)).status).toBe(400);
            contractManager.getMappings.mockRejectedValue(
                new DomainError('The contract manager is not reachable', 502)
            );
            expect((await call('GET', '/mappings')).status).toBe(502);
        });
    });

    describe('reading', () => {
        it('gives a page as the contract manager has it, with what is known of the total, to a seller', async () => {
            contractManager.listTemplates.mockImplementation((page: number) =>
                Promise.resolve(page === 1 ? [template('c')] : [template('a'), template('b')])
            );
            const res = await call('GET', '?limit=2&offset=0');
            expect(res.status).toBe(200);
            expect(contractManager.listTemplates).toHaveBeenCalledWith(0, 2, undefined);
            expect(contractManager.listTemplates).toHaveBeenCalledWith(1, 2, undefined);
            expect(res.headers.get('x-total-count')).toBe('3');
            const body = (await res.json()) as { id: string; editable: boolean; appliesTo?: unknown }[];
            expect(body.map((one) => one.id)).toEqual(['a', 'b']);
            expect(body[0]).toMatchObject({ editable: false, odrl: POLICY, placeholders: [] });
            expect(body[0]).not.toHaveProperty('appliesTo');
        });

        it('does not look at the next page when this one is not full', async () => {
            contractManager.listTemplates.mockResolvedValue([template('a')]);
            const res = await call('GET', '?limit=5&offset=10');
            expect(res.headers.get('x-total-count')).toBe('11');
            expect(contractManager.listTemplates).toHaveBeenCalledTimes(1);
            expect(contractManager.listTemplates).toHaveBeenCalledWith(2, 5, undefined);
        });

        it('answers 400 to an offset that does not start a page, or a query that is not valid', async () => {
            expect((await call('GET', '?limit=5&offset=3')).status).toBe(400);
            expect((await call('GET', '?limit=0')).status).toBe(400);
            expect(contractManager.listTemplates).not.toHaveBeenCalled();
        });

        it('reads one, and tells an administrator that it can be changed', async () => {
            contractManager.getTemplate.mockResolvedValue(template('a', { description: 'D', naturalLanguage: 'N' }));
            const res = await call('GET', '/a', AS_ADMIN);
            expect(contractManager.getTemplate).toHaveBeenCalledWith('a', undefined);
            expect(await res.json()).toMatchObject({ id: 'a', description: 'D', naturalLanguage: 'N', editable: true });
        });

        it('asks the remote contract management of the organisation when it has one', async () => {
            remotes.of.mockResolvedValue(REMOTE);
            contractManager.listTemplates.mockResolvedValue([]);
            contractManager.getTemplate.mockResolvedValue(template('a'));
            await call('GET', '');
            await call('GET', '/a');
            expect(contractManager.listTemplates).toHaveBeenCalledWith(0, 20, REMOTE);
            expect(contractManager.getTemplate).toHaveBeenCalledWith('a', REMOTE);
        });

        it('leaves the remote out when `local` asks for what this contract manager has', async () => {
            remotes.of.mockResolvedValue(REMOTE);
            contractManager.listTemplates.mockResolvedValue([]);
            contractManager.getTemplate.mockResolvedValue(template('a'));
            await call('GET', '?local=true');
            await call('GET', '/a?local=true');
            expect(contractManager.listTemplates).toHaveBeenCalledWith(0, 20, undefined);
            expect(contractManager.getTemplate).toHaveBeenCalledWith('a', undefined);
            expect(remotes.of).not.toHaveBeenCalled();
        });

        it('refuses a `local` that is not true or false', async () => {
            expect((await call('GET', '?local=maybe')).status).toBe(400);
        });

        it('tells the client what is its fault (404) and not what is the contract manager’s', async () => {
            contractManager.getTemplate.mockRejectedValue(new DomainError('Template not found', 404));
            expect((await call('GET', '/nope')).status).toBe(404);
            contractManager.getTemplate.mockRejectedValue(
                new DomainError('The contract manager is not reachable', 502)
            );
            expect((await call('GET', '/a')).status).toBe(502);
        });
    });

    describe('writing', () => {
        it('is only for an administrator, who is refused before the body is read', async () => {
            expect((await call('POST', '', AS_SELLER, { name: 'A', odrl: POLICY })).status).toBe(403);
            expect((await call('PUT', '/a', AS_SELLER, { name: 'A', odrl: POLICY })).status).toBe(403);
            expect((await call('DELETE', '/a')).status).toBe(403);
            expect(contractManager.createTemplate).not.toHaveBeenCalled();
            expect(contractManager.replaceTemplate).not.toHaveBeenCalled();
            expect(contractManager.removeTemplate).not.toHaveBeenCalled();
        });

        it('makes a template (201) with what is sent, and nothing else', async () => {
            contractManager.createTemplate.mockResolvedValue(template('new'));
            const res = await call('POST', '', AS_ADMIN, {
                name: ' Read only ',
                description: 'Reads',
                odrl: POLICY,
                appliesTo: ['api'],
                scope: 'platform'
            });
            expect(res.status).toBe(201);
            expect(contractManager.createTemplate).toHaveBeenCalledWith(
                { name: 'Read only', description: 'Reads', odrl: POLICY, placeholders: [] },
                undefined
            );
            expect(await res.json()).toMatchObject({ id: 'new', editable: true });
        });

        it('replaces and removes at the remote contract management when the organisation has one', async () => {
            remotes.of.mockResolvedValue(REMOTE);
            contractManager.createTemplate.mockResolvedValue(template('new'));
            contractManager.replaceTemplate.mockResolvedValue(template('a'));
            contractManager.removeTemplate.mockResolvedValue(undefined);
            await call('POST', '', AS_ADMIN, { name: 'A', odrl: POLICY });
            expect((await call('PUT', '/a', AS_ADMIN, { name: 'A', odrl: POLICY })).status).toBe(200);
            expect((await call('DELETE', '/a', AS_ADMIN)).status).toBe(204);
            expect(contractManager.createTemplate.mock.calls[0]?.[1]).toEqual(REMOTE);
            expect(contractManager.replaceTemplate).toHaveBeenCalledWith(
                'a',
                expect.objectContaining({ name: 'A' }),
                REMOTE
            );
            expect(contractManager.removeTemplate).toHaveBeenCalledWith('a', REMOTE);
        });

        it('refuses a body that is not valid (400) without asking the contract manager', async () => {
            for (const body of [{}, { name: '', odrl: POLICY }, { name: 'A' }, { name: 'A', odrl: 'text' }]) {
                expect((await call('POST', '', AS_ADMIN, body)).status, JSON.stringify(body)).toBe(400);
            }
            expect(contractManager.createTemplate).not.toHaveBeenCalled();
        });

        it('passes on a 400 of the contract manager with its reason', async () => {
            contractManager.createTemplate.mockRejectedValue(new DomainError('The PAP cannot translate it', 400));
            const res = await call('POST', '', AS_ADMIN, { name: 'A', odrl: POLICY });
            expect(res.status).toBe(400);
            expect(JSON.stringify(await res.json())).toContain('The PAP cannot translate it');
        });

        describe('placeholders', () => {
            const placeholder = { key: 'PRICE', name: 'Price', type: 'number' };
            const withToken = { ...POLICY, 'odrl:constraint': '{{PRICE}}' };

            it('keeps them as described', async () => {
                contractManager.createTemplate.mockResolvedValue(template('p'));
                const res = await call('POST', '', AS_ADMIN, {
                    name: 'A',
                    odrl: withToken,
                    naturalLanguage: 'Costs {{PRICE}}',
                    placeholders: [{ ...placeholder, options: ['1', '2'] }]
                });
                expect(res.status).toBe(201);
                expect(contractManager.createTemplate.mock.calls[0]?.[0]).toMatchObject({
                    naturalLanguage: 'Costs {{PRICE}}',
                    placeholders: [{ ...placeholder, options: ['1', '2'] }]
                });
            });

            it('refuses a placeholder with no token, a token with no placeholder, a repeated key, a bad key or an option of another type', async () => {
                const bodies = [
                    { name: 'A', odrl: POLICY, placeholders: [placeholder] },
                    { name: 'A', odrl: withToken },
                    { name: 'A', odrl: withToken, placeholders: [placeholder, placeholder] },
                    { name: 'A', odrl: withToken, placeholders: [{ ...placeholder, key: 'price' }] },
                    { name: 'A', odrl: withToken, placeholders: [{ ...placeholder, options: ['cheap'] }] }
                ];
                for (const body of bodies) {
                    expect((await call('POST', '', AS_ADMIN, body)).status, JSON.stringify(body)).toBe(400);
                }
                expect(contractManager.createTemplate).not.toHaveBeenCalled();
            });
        });
    });

    it('has no route of kinds: what is under it that is not a template is closed (404)', async () => {
        expect((await call('GET', '/a/b')).status).toBe(404);
        expect((await call('POST', '/platform', AS_ADMIN, {})).status).toBe(404);
        expect((await call('PATCH', '/a/enabled', AS_ADMIN, { enabled: false })).status).toBe(404);
    });
});

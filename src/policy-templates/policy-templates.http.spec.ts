import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthModule } from '../auth/auth.module';
import { createApp } from '../bootstrap';
import { AppConfigModule } from '../config/app-config.module';
import { FeatureGuard } from '../features/feature.guard';
import { LoggingModule } from '../logging/logging.module';
import { FakeFeaturesModule, featuresOn } from '../testing/fake-features';
import { SYSTEM_OWNER } from '../templates/system-owner';
import { AS_ADMIN, AS_ORGANISATION, AS_PLATFORM, AS_SELLER, LOGGED_IN, useFakeLogin } from '../testing/fake-login';
import { InMemoryRepository } from '../testing/in-memory.repository';
import { PolicyTemplateController } from './policy-template.controller';
import { PolicyTemplateRepository } from './policy-template.repository';
import type { PolicyTemplate } from './policy-template.schema';
import { PolicyTemplateService } from './policy-template.service';

const kept = new InMemoryRepository<PolicyTemplate>();

/** The route as `PolicyTemplatesModule` has it, with no database. */
@Module({
    controllers: [PolicyTemplateController],
    providers: [
        PolicyTemplateService,
        { provide: PolicyTemplateRepository, useValue: kept },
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
const JSON_HEADERS = { 'content-type': 'application/json' };
let app: NestExpressApplication;
let url: string;

const call = (
    method: string,
    path: string,
    headers: Record<string, string> = LOGGED_IN,
    body?: unknown
): Promise<Response> =>
    fetch(`${url}/policyTemplates${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, ...JSON_HEADERS },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
const make = async (name = 'Read only', headers: Record<string, string> = LOGGED_IN): Promise<{ id: string }> =>
    (await (await call('POST', '', headers, { name, odrl: POLICY })).json()) as { id: string };
const names = async (query: string): Promise<string[]> =>
    ((await (await call('GET', query)).json()) as { name: string }[]).map((template) => template.name);

beforeAll(async () => {
    app = await createApp(Root);
    useFakeLogin(app);
    await app.listen(0);
    url = await app.getUrl();
});

afterAll(() => app.close());

beforeEach(async () => {
    featuresOn.clear();
    featuresOn.add('policyTemplates');
    await kept.deleteMany({});
});

describe('/policyTemplates', () => {
    it('does not exist while the feature is off', async () => {
        featuresOn.clear();

        for (const [method, path] of [
            ['GET', ''],
            ['POST', ''],
            ['GET', '/x'],
            ['PUT', '/x'],
            ['DELETE', '/x']
        ] as const) {
            const res = await call(
                method,
                path,
                LOGGED_IN,
                method === 'POST' || method === 'PUT' ? { name: 'A', odrl: POLICY } : undefined
            );
            expect(res.status, `${method} ${path}`).toBe(404);
        }
        expect(await kept.count()).toBe(0);
    });

    it('is private', async () => {
        for (const [method, path] of [
            ['GET', ''],
            ['POST', ''],
            ['GET', '/x'],
            ['PUT', '/x'],
            ['DELETE', '/x']
        ] as const) {
            expect((await call(method, path, {})).status, `${method} ${path}`).toBe(401);
        }
    });

    it('makes a template (201) and tells it without its owner, with every use when none is said', async () => {
        const res = await call('POST', '', LOGGED_IN, {
            name: ' Read only ',
            description: 'Anyone can read',
            odrl: POLICY,
            ownerId: 'forged'
        });
        const body = (await res.json()) as Record<string, unknown>;

        expect(res.status).toBe(201);
        expect(body).toMatchObject({
            name: 'Read only',
            description: 'Anyone can read',
            odrl: POLICY,
            appliesTo: [],
            version: 1
        });
        expect(Object.keys(body)).not.toContain('ownerId');
        expect((await kept.find())[0]?.ownerId).toBe('u-ana');
    });

    it('keeps the uses it is meant for, once each and in the order of the list of uses', async () => {
        const res = await call('POST', '', LOGGED_IN, {
            name: 'Dataset or API',
            odrl: POLICY,
            appliesTo: ['dataset', 'api', 'dataset']
        });

        expect(((await res.json()) as { appliesTo: string[] }).appliesTo).toEqual(['api', 'dataset']);
    });

    it('knows the uses of an authorization policy of a product and of the data space offer, and orders them as the list of uses does', async () => {
        const res = await call('POST', '', LOGGED_IN, {
            name: 'All the uses',
            odrl: POLICY,
            appliesTo: ['dsp-contract', 'authorization', 'dsp-access', 'dataset', 'api']
        });

        expect(((await res.json()) as { appliesTo: string[] }).appliesTo).toEqual([
            'api',
            'dataset',
            'authorization',
            'dsp-access',
            'dsp-contract'
        ]);
    });

    it('refuses a body that is not valid (400) and a name the owner already has (409)', async () => {
        for (const body of [
            {},
            { name: 'A' },
            { name: 'A', odrl: [] },
            { name: 'A', odrl: 'text' },
            { name: 'A', odrl: POLICY, appliesTo: ['somewhere'] },
            { name: 'A', odrl: POLICY, appliesTo: 'api' },
            { name: '', odrl: POLICY }
        ]) {
            expect((await call('POST', '', LOGGED_IN, body)).status, JSON.stringify(body)).toBe(400);
        }
        await make('Read only');

        expect((await call('POST', '', LOGGED_IN, { name: 'read ONLY', odrl: POLICY })).status).toBe(409);
        expect(await kept.count()).toBe(1);
    });

    it('keeps a policy as it was sent, even one that is not ODRL', async () => {
        const odd = { 'odrl:uid': 'urn:uuid:1', nested: { $where: 'x', 'a.b': [1, { c: null }] } };

        const { id } = (await (await call('POST', '', LOGGED_IN, { name: 'Odd', odrl: odd })).json()) as {
            id: string;
        };

        expect(await (await call('GET', `/${id}`)).json()).toMatchObject({ odrl: odd });
    });

    describe('placeholders', () => {
        const WITH_TOKEN = { ...POLICY, 'odrl:uid': 'urn:{{TARGET_ID}}', 'odrl:limit': '{{MAX}}' };
        const TARGET = { key: 'TARGET_ID', name: 'Target', type: 'string' };
        const MAX = { key: 'MAX', name: 'Maximum', description: 'How many', type: 'number', options: ['1', '5'] };

        it('keeps them as described, with the optional natural language, and gives them back', async () => {
            const body = {
                name: 'Limited',
                odrl: WITH_TOKEN,
                placeholders: [TARGET, MAX],
                naturalLanguage: 'Up to {{MAX}}'
            };

            const { id } = (await (await call('POST', '', LOGGED_IN, body)).json()) as { id: string };

            expect(await (await call('GET', `/${id}`)).json()).toMatchObject({
                odrl: WITH_TOKEN,
                placeholders: [TARGET, MAX],
                naturalLanguage: 'Up to {{MAX}}'
            });
        });

        it('has none when none is sent, and a token is then a plain text only if there is none', async () => {
            const { id } = await make();

            expect(await (await call('GET', `/${id}`)).json()).toMatchObject({ placeholders: [] });
        });

        it('refuses a placeholder with no token in the policy, a token with no placeholder, a repeated key, a key or type that is not valid', async () => {
            for (const body of [
                { name: 'A', odrl: POLICY, placeholders: [TARGET] },
                { name: 'A', odrl: WITH_TOKEN, placeholders: [TARGET] },
                { name: 'A', odrl: WITH_TOKEN, placeholders: [TARGET, TARGET, MAX] },
                { name: 'A', odrl: { ...POLICY, x: '{{lower}}' }, placeholders: [{ ...TARGET, key: 'lower' }] },
                { name: 'A', odrl: { ...POLICY, x: '{{lower}}' }, placeholders: [] },
                { name: 'A', odrl: { ...POLICY, x: '{{ A }}' }, placeholders: [{ ...TARGET, key: 'A' }] },
                { name: 'A', odrl: WITH_TOKEN, placeholders: [TARGET, { ...MAX, type: 'object' }] },
                { name: 'A', odrl: WITH_TOKEN, placeholders: [TARGET, { ...MAX, name: '' }] },
                { name: 'A', odrl: WITH_TOKEN, placeholders: [TARGET, { ...MAX, options: ['1', 'many'] }] },
                {
                    name: 'A',
                    odrl: WITH_TOKEN,
                    placeholders: [TARGET, { ...MAX, type: 'boolean', options: ['true', 'yes'] }]
                },
                {
                    name: 'A',
                    odrl: WITH_TOKEN,
                    placeholders: [TARGET, { ...MAX, type: 'xsd:date', options: ['2026-12-03', '03/12/2026'] }]
                }
            ]) {
                expect((await call('POST', '', LOGGED_IN, body)).status, JSON.stringify(body)).toBe(400);
            }
            expect(await kept.count()).toBe(0);
        });

        it('takes the natural language away when a template is replaced without it', async () => {
            const { id } = (await (
                await call('POST', '', LOGGED_IN, { name: 'A', odrl: POLICY, naturalLanguage: 'Some text' })
            ).json()) as { id: string };

            await call('PUT', `/${id}`, LOGGED_IN, { name: 'A', odrl: POLICY });

            expect(await (await call('GET', `/${id}`)).json()).not.toHaveProperty('naturalLanguage');
        });

        it('checks them when a template is replaced too', async () => {
            const { id } = await make();

            expect(
                (await call('PUT', `/${id}`, LOGGED_IN, { name: 'A', odrl: POLICY, placeholders: [TARGET] })).status
            ).toBe(400);
            expect(
                (await call('PUT', `/${id}`, LOGGED_IN, { name: 'A', odrl: WITH_TOKEN, placeholders: [TARGET, MAX] }))
                    .status
            ).toBe(200);
        });
    });

    it('lists, reads, replaces whole and removes the templates of the caller', async () => {
        const { id } = await make();

        expect(((await (await call('GET', '')).json()) as unknown[]).length).toBe(1);
        expect(await (await call('GET', `/${id}`)).json()).toMatchObject({
            id,
            name: 'Read only',
            odrl: POLICY,
            version: 1
        });

        const replaced = await call('PUT', `/${id}`, LOGGED_IN, {
            name: 'Read only 2',
            odrl: { '@type': 'odrl:Set' },
            appliesTo: ['api']
        });
        expect(replaced.status).toBe(200);
        expect(await replaced.json()).toMatchObject({
            id,
            name: 'Read only 2',
            odrl: { '@type': 'odrl:Set' },
            appliesTo: ['api'],
            version: 2
        });

        expect((await call('DELETE', `/${id}`)).status).toBe(204);
        expect((await call('GET', `/${id}`)).status).toBe(404);
    });

    it('says how many templates there are in X-Total-Count and gives the page asked for', async () => {
        for (const name of ['d', 'a', 'c', 'b', 'e']) {
            await make(name);
        }

        const second = await call('GET', '?sort=name&limit=2&offset=2');

        expect(second.headers.get('x-total-count')).toBe('5');
        expect(await names('?sort=name&limit=2&offset=2')).toEqual(['c', 'd']);
        expect(await names('?sort=-name&limit=2')).toEqual(['e', 'd']);
    });

    it('searches by name, without regard to case and taking the text as plain text, and counts what it found', async () => {
        for (const name of ['Read only', 'Read and write', 'Pay per use', 'Any (all)']) {
            await make(name);
        }

        expect(await names('?sort=name&q=READ')).toEqual(['Read and write', 'Read only']);
        expect((await call('GET', '?q=read')).headers.get('x-total-count')).toBe('2');
        expect(await names('?sort=name&q=(all)')).toEqual(['Any (all)']);
        expect(await names('?q=.*')).toEqual([]);
        expect(await names('?sort=name&q=')).toHaveLength(4);
    });

    it('answers 400 to a query that is not valid', async () => {
        for (const query of ['?limit=0', '?limit=201', '?offset=-1', '?sort=ownerId', '?limit=x']) {
            expect((await call('GET', query)).status, query).toBe(400);
        }
    });

    it('answers 400 to a replace that is not valid and 409 to a name that another template has', async () => {
        await make('One');
        const { id } = await make('Two');

        expect((await call('PUT', `/${id}`, LOGGED_IN, { name: 'Two' })).status).toBe(400);
        expect((await call('PUT', `/${id}`, LOGGED_IN, { name: 'one', odrl: POLICY })).status).toBe(409);
    });

    it('is private to its owner: another user, or the organisation they act for, gets a 404 and changes nothing', async () => {
        const { id } = await make('Read only', LOGGED_IN);

        for (const [method, body] of [
            ['GET', undefined],
            ['PUT', { name: 'Mine', odrl: POLICY }],
            ['DELETE', undefined]
        ] as const) {
            expect((await call(method, `/${id}`, AS_ORGANISATION, body)).status, method).toBe(404);
        }
        expect(await (await call('GET', '', AS_ORGANISATION)).json()).toEqual([]);
        expect((await call('GET', `/${id}`)).status).toBe(200);
    });

    it('has no route of kinds: what is under it that is not a template is closed (404)', async () => {
        expect((await call('GET', '/a/b')).status).toBe(404);
        expect((await call('PATCH', '')).status).toBe(404);
    });
});

describe('/policyTemplates of the platform', () => {
    type View = {
        id: string;
        name: string;
        scope: string;
        editable: boolean;
        readOnly: boolean;
        enabled: boolean;
        version: number;
    };
    const json = async (response: Response): Promise<View> => (await response.json()) as View;
    const platform = async (name = 'Platform policy'): Promise<string> =>
        (await json(await call('POST', '/platform', AS_ADMIN, { name, odrl: POLICY }))).id;
    /** What start-up leaves: a template of the platform that nobody can change through the API. */
    const loaded = async (name = 'From the configuration'): Promise<string> => {
        await kept.create({
            id: `default:${name}`,
            ownerId: SYSTEM_OWNER,
            name,
            policyJson: JSON.stringify(POLICY),
            placeholders: [],
            naturalLanguage: '',
            appliesTo: [],
            readOnly: true,
            enabled: true,
            version: 1,
            createdAt: '2026-12-03T10:00:00.000Z',
            updatedAt: '2026-12-03T10:00:00.000Z'
        } as PolicyTemplate);
        return `default:${name}`;
    };
    const listed = async (headers: Record<string, string> = LOGGED_IN, query = ''): Promise<View[]> =>
        (await (await call('GET', query, headers)).json()) as View[];
    const patch = (id: string, headers: Record<string, string>, body: unknown): Promise<Response> =>
        call('PATCH', `/${id}/enabled`, headers, body);

    beforeAll(() => {
        useFakeLogin(app);
    });

    it('is made only by an administrator, through its own route, and is the platform’s and not theirs', async () => {
        const made = await call('POST', '/platform', AS_ADMIN, { name: 'For all', odrl: POLICY });

        expect(made.status).toBe(201);
        expect(await json(made)).toMatchObject({ scope: 'platform', editable: true, readOnly: false, enabled: true });
        expect((await kept.find({ ownerId: SYSTEM_OWNER })).map((template) => template.name)).toEqual(['For all']);
        expect((await call('POST', '/platform', LOGGED_IN, { name: 'Mine', odrl: POLICY })).status).toBe(403);
        expect((await call('POST', '/platform', AS_ORGANISATION, { name: 'Org', odrl: POLICY })).status).toBe(403);
        expect((await call('POST', '/platform', AS_ADMIN, { name: 'Bad', odrl: 'text' })).status).toBe(400);
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(1);
    });

    it('is never made by a body that asks for it: the owner is always the caller', async () => {
        await call('POST', '', AS_ADMIN, { name: 'Asked', odrl: POLICY, scope: 'platform', ownerId: SYSTEM_OWNER });

        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(0);
        expect((await kept.findOne({ name: 'Asked' }))?.ownerId).toBe('u-root');
    });

    it('makes an own template as it did, and says so in the view', async () => {
        const { id } = await make('Mine');

        expect(await json(await call('GET', `/${id}`))).toMatchObject({
            scope: 'own',
            editable: true,
            readOnly: false,
            enabled: true
        });
    });

    it('is listed for everybody together with their own, and never what somebody else owns', async () => {
        await platform('Shared');
        await make('Ana only');
        await make('Sam only', AS_SELLER);

        expect((await listed(LOGGED_IN)).map((template) => template.name).toSorted()).toEqual(['Ana only', 'Shared']);
        expect((await listed(AS_SELLER)).map((template) => template.name).toSorted()).toEqual(['Sam only', 'Shared']);
        expect((await listed(AS_ORGANISATION)).map((template) => template.name)).toEqual(['Shared']);
    });

    it('counts, pages and searches over both, as one list', async () => {
        await platform('Alpha shared');
        await make('Alpha mine');
        await make('Beta mine');

        const response = await call('GET', '?q=alpha&limit=1&sort=name');

        expect(((await response.json()) as View[]).map((template) => template.name)).toEqual(['Alpha mine']);
        expect(response.headers.get('x-total-count')).toBe('2');
    });

    it('is read by anybody, and changed or removed only by an administrator', async () => {
        const id = await platform();

        expect(await json(await call('GET', `/${id}`, AS_SELLER))).toMatchObject({
            scope: 'platform',
            editable: false
        });
        expect((await call('PUT', `/${id}`, LOGGED_IN, { name: 'Changed', odrl: POLICY })).status).toBe(403);
        expect((await call('DELETE', `/${id}`, LOGGED_IN)).status).toBe(403);
        expect((await call('PUT', `/${id}`, AS_ORGANISATION, { name: 'Changed', odrl: POLICY })).status).toBe(403);

        const replaced = await call('PUT', `/${id}`, AS_ADMIN, { name: 'Changed', odrl: POLICY });
        expect(await json(replaced)).toMatchObject({ name: 'Changed', version: 2, scope: 'platform' });
        expect((await call('DELETE', `/${id}`, AS_ADMIN)).status).toBe(204);
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(0);
    });

    it('is not changed or removed by anybody when it is read-only, and is not editable for the administrator either', async () => {
        const id = await loaded();

        expect(await json(await call('GET', `/${id}`, AS_ADMIN))).toMatchObject({ readOnly: true, editable: false });
        expect(await json(await call('GET', `/${id}`, LOGGED_IN))).toMatchObject({ readOnly: true, editable: false });
        expect((await call('PUT', `/${id}`, AS_ADMIN, { name: 'Changed', odrl: POLICY })).status).toBe(403);
        expect((await call('DELETE', `/${id}`, AS_ADMIN)).status).toBe(403);
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(1);
    });

    it('can be asked for only the platform’s, or only the caller’s own', async () => {
        await platform('Shared');
        await make('Mine', AS_ADMIN);

        expect((await listed(AS_ADMIN)).map((template) => template.name).toSorted()).toEqual(['Mine', 'Shared']);
        expect((await listed(AS_ADMIN, '?scope=platform')).map((template) => template.name)).toEqual(['Shared']);
        expect((await listed(AS_ADMIN, '?scope=own')).map((template) => template.name)).toEqual(['Mine']);
        expect((await listed(LOGGED_IN, '?scope=platform')).map((template) => template.name)).toEqual(['Shared']);
        expect((await call('GET', '?scope=somewhere')).status).toBe(400);
    });

    describe('the switch (enabled)', () => {
        it('hides it from everybody but an administrator, who still sees it and can ask for either kind', async () => {
            const id = await platform('Switched');
            await platform('Always on');

            const off = await patch(id, AS_ADMIN, { enabled: false });
            expect(await json(off)).toMatchObject({ enabled: false, scope: 'platform' });

            expect((await listed(LOGGED_IN)).map((template) => template.name)).toEqual(['Always on']);
            expect((await call('GET', `/${id}`, LOGGED_IN)).status).toBe(404);
            expect((await listed(AS_ADMIN)).map((template) => template.name).toSorted()).toEqual([
                'Always on',
                'Switched'
            ]);
            expect((await listed(AS_ADMIN, '?enabled=true')).map((template) => template.name)).toEqual(['Always on']);
            expect((await listed(AS_ADMIN, '?enabled=false')).map((template) => template.name)).toEqual(['Switched']);
            expect((await call('GET', `/${id}`, AS_ADMIN)).status).toBe(200);
        });

        it('gives it back when it is switched on again, and a user cannot ask for what is off', async () => {
            const id = await platform('Switched');
            await patch(id, AS_ADMIN, { enabled: false });

            expect((await listed(LOGGED_IN, '?enabled=false')).map((template) => template.name)).toEqual([]);
            await patch(id, AS_ADMIN, { enabled: true });
            expect((await listed(LOGGED_IN)).map((template) => template.name)).toEqual(['Switched']);
        });

        it('is allowed on a read-only one, and it is not a change of what it holds', async () => {
            const id = await loaded();

            const off = await json(await patch(id, AS_ADMIN, { enabled: false }));

            expect(off).toMatchObject({ enabled: false, readOnly: true, version: 1 });
            expect((await listed(LOGGED_IN)).map((template) => template.name)).toEqual([]);
        });

        it('is only for an administrator, and only for a template of the platform', async () => {
            const id = await platform();
            const { id: mine } = await make('Mine', AS_ADMIN);

            expect((await patch(id, LOGGED_IN, { enabled: false })).status).toBe(403);
            expect((await patch(id, AS_ORGANISATION, { enabled: false })).status).toBe(403);
            expect((await patch(mine, AS_ADMIN, { enabled: false })).status).toBe(400);
            expect((await patch('nothing', AS_ADMIN, { enabled: false })).status).toBe(404);
            expect((await kept.findOne({ id }))?.enabled).toBe(true);
        });

        it('refuses a body that is not a boolean, or not an object', async () => {
            const id = await platform();

            for (const body of [{}, { enabled: 'yes' }, { enabled: null }, []]) {
                expect((await patch(id, AS_ADMIN, body)).status, JSON.stringify(body)).toBe(400);
            }
        });
    });

    it('can have a name that an own template has, but not one that another of the platform has', async () => {
        await make('Same name');

        expect((await call('POST', '/platform', AS_ADMIN, { name: 'Same name', odrl: POLICY })).status).toBe(201);
        expect((await call('POST', '/platform', AS_ADMIN, { name: 'same NAME', odrl: POLICY })).status).toBe(409);
        expect((await call('POST', '', AS_ADMIN, { name: 'Same name', odrl: POLICY })).status).toBe(201);
    });

    it('cannot be acted as: an identity that is the owner of the platform’s templates is refused', async () => {
        await platform();

        for (const [method, path] of [
            ['GET', ''],
            ['POST', ''],
            ['GET', '/x'],
            ['DELETE', '/x']
        ] as const) {
            expect(
                (await call(method, path, AS_PLATFORM, method === 'POST' ? { name: 'A', odrl: POLICY } : undefined))
                    .status,
                `${method} ${path}`
            ).toBe(403);
        }
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(1);
    });
});

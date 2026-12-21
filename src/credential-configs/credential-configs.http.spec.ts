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
import { CredentialConfigController } from './credential-config.controller';
import { CredentialConfigRepository } from './credential-config.repository';
import type { CredentialConfig } from './credential-config.schema';
import { CredentialConfigService } from './credential-config.service';

const kept = new InMemoryRepository<CredentialConfig>();

/** The route as `CredentialConfigsModule` has it, with no database. */
@Module({
    controllers: [CredentialConfigController],
    providers: [
        CredentialConfigService,
        { provide: CredentialConfigRepository, useValue: kept },
        { provide: APP_GUARD, useClass: FeatureGuard }
    ]
})
class FakeCredentialConfigsModule {}

@Module({ imports: [AppConfigModule, LoggingModule, AuthModule, FakeFeaturesModule, FakeCredentialConfigsModule] })
class Root {}

const CONFIG = {
    credentialsType: 'OperatorCredential',
    claims: [{ name: 'roles', path: '$.roles[*]', allowedValues: ['OPERATOR'] }]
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
    fetch(`${url}/credentialConfigs${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, ...JSON_HEADERS },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
const make = async (name = 'Operator', headers: Record<string, string> = LOGGED_IN): Promise<{ id: string }> =>
    (await (await call('POST', '', headers, { name, config: CONFIG })).json()) as { id: string };

beforeAll(async () => {
    app = await createApp(Root);
    useFakeLogin(app);
    await app.listen(0);
    url = await app.getUrl();
});

afterAll(() => app.close());

beforeEach(async () => {
    featuresOn.clear();
    featuresOn.add('credentialTemplates');
    await kept.deleteMany({});
});

describe('/credentialConfigs', () => {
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
                method === 'POST' || method === 'PUT' ? { name: 'A', config: CONFIG } : undefined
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

    it('makes a template (201) and tells it without its owner', async () => {
        const res = await call('POST', '', LOGGED_IN, {
            name: ' Operator ',
            description: 'For operators',
            config: CONFIG,
            ownerId: 'forged'
        });
        const body = (await res.json()) as Record<string, unknown>;

        expect(res.status).toBe(201);
        expect(body).toMatchObject({ name: 'Operator', description: 'For operators', config: CONFIG, version: 1 });
        expect(Object.keys(body)).not.toContain('ownerId');
        expect((await kept.find())[0]?.ownerId).toBe('u-ana');
    });

    it('refuses a body that is not valid (400) and a name the owner already has (409)', async () => {
        for (const body of [
            {},
            { name: 'A' },
            { name: 'A', config: [] },
            { name: 'A', config: {} },
            { name: 'A', config: { claims: [] } },
            { name: 'A', config: { credentialsType: '  ' } },
            { name: 'A', config: { credentialsType: 5 } },
            { name: '', config: CONFIG }
        ]) {
            expect((await call('POST', '', LOGGED_IN, body)).status, JSON.stringify(body)).toBe(400);
        }
        await make('Operator');

        expect((await call('POST', '', LOGGED_IN, { name: 'operator', config: CONFIG })).status).toBe(409);
        expect(await kept.count()).toBe(1);
    });

    it('lists, reads, replaces and removes the templates of the caller', async () => {
        const { id } = await make();

        const list = await call('GET', '');
        expect(list.status).toBe(200);
        expect(((await list.json()) as unknown[]).length).toBe(1);

        const one = await call('GET', `/${id}`);
        expect(one.status).toBe(200);
        expect(await one.json()).toMatchObject({ id, name: 'Operator', config: CONFIG, version: 1 });

        const replaced = await call('PUT', `/${id}`, LOGGED_IN, {
            name: 'Operator 2',
            config: { credentialsType: 'Other' }
        });
        expect(replaced.status).toBe(200);
        expect(await replaced.json()).toMatchObject({
            id,
            name: 'Operator 2',
            config: { credentialsType: 'Other' },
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

        expect(second.status).toBe(200);
        expect(second.headers.get('x-total-count')).toBe('5');
        expect(((await second.json()) as { name: string }[]).map((template) => template.name)).toEqual(['c', 'd']);
    });

    it('sorts, and keeps only the kind of credential asked for', async () => {
        const typed = async (name: string, credentialsType: string) =>
            call('POST', '', LOGGED_IN, { name, config: { credentialsType } });
        await typed('Bravo', 'Zeta');
        await typed('alpha', 'Alpha');
        await typed('Charlie', 'Zeta');
        const names = async (query: string) =>
            ((await (await call('GET', query)).json()) as { name: string }[]).map((template) => template.name);

        expect(await names('?sort=-name')).toEqual(['Charlie', 'Bravo', 'alpha']);
        expect(await names('?sort=credentialsType')).toEqual(['alpha', 'Bravo', 'Charlie']);
        expect(await names('?sort=name&credentialsType=Zeta')).toEqual(['Bravo', 'Charlie']);
        const filtered = await call('GET', '?credentialsType=Zeta');
        expect(filtered.headers.get('x-total-count')).toBe('2');
    });

    it('tells the kinds of credential of the templates of the caller, and only theirs', async () => {
        await call('POST', '', LOGGED_IN, { name: 'One', config: { credentialsType: 'B' } });
        await call('POST', '', LOGGED_IN, { name: 'Two', config: { credentialsType: 'A' } });
        await call('POST', '', AS_ORGANISATION, { name: 'Org', config: { credentialsType: 'Z' } });

        const res = await call('GET', '/types');

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual(['A', 'B']);
        expect(await (await call('GET', '/types', AS_ORGANISATION)).json()).toEqual(['Z']);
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
        expect((await call('PUT', `/${id}`, LOGGED_IN, { name: 'one', config: CONFIG })).status).toBe(409);
    });

    it('is private to its owner: another user, or the organisation they act for, gets a 404 and changes nothing', async () => {
        const { id } = await make('Operator', LOGGED_IN);

        for (const [method, body] of [
            ['GET', undefined],
            ['PUT', { name: 'Mine', config: CONFIG }],
            ['DELETE', undefined]
        ] as const) {
            expect((await call(method, `/${id}`, AS_ORGANISATION, body)).status, method).toBe(404);
        }
        expect(await (await call('GET', '', AS_ORGANISATION)).json()).toEqual([]);
        expect((await call('GET', `/${id}`)).status).toBe(200);
    });

    it('closes everything else under it (404)', async () => {
        expect((await call('GET', '/a/b')).status).toBe(404);
        expect((await call('PATCH', '')).status).toBe(404);
    });
});

describe('/credentialConfigs of the platform', () => {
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
    const platform = async (name = 'Platform config', credentialsType = 'PlatformCredential'): Promise<string> =>
        (await json(await call('POST', '/platform', AS_ADMIN, { name, config: { credentialsType } }))).id;
    /** What start-up leaves: a template of the platform that nobody can change through the API. */
    const loaded = async (name = 'From the configuration', credentialsType = 'LoadedCredential'): Promise<string> => {
        await kept.create({
            id: `default:${name}`,
            ownerId: SYSTEM_OWNER,
            name,
            configJson: JSON.stringify({ credentialsType }),
            credentialsType,
            readOnly: true,
            enabled: true,
            version: 1,
            createdAt: '2026-12-03T10:00:00.000Z',
            updatedAt: '2026-12-03T10:00:00.000Z'
        } as CredentialConfig);
        return `default:${name}`;
    };
    const listed = async (headers: Record<string, string> = LOGGED_IN, query = ''): Promise<View[]> =>
        (await (await call('GET', query, headers)).json()) as View[];
    const listedNames = async (headers: Record<string, string> = LOGGED_IN, query = ''): Promise<string[]> =>
        (await listed(headers, query)).map((template) => template.name).toSorted();
    const types = async (headers: Record<string, string> = LOGGED_IN): Promise<string[]> =>
        (await (await call('GET', '/types', headers)).json()) as string[];
    const patch = (id: string, headers: Record<string, string>, body: unknown): Promise<Response> =>
        call('PATCH', `/${id}/enabled`, headers, body);

    beforeAll(() => {
        useFakeLogin(app);
    });

    it('is made only by an administrator, through its own route, and is the platform’s and not theirs', async () => {
        const made = await call('POST', '/platform', AS_ADMIN, { name: 'For all', config: CONFIG });

        expect(made.status).toBe(201);
        expect(await json(made)).toMatchObject({ scope: 'platform', editable: true, readOnly: false, enabled: true });
        expect((await kept.find({ ownerId: SYSTEM_OWNER })).map((template) => template.name)).toEqual(['For all']);
        expect((await call('POST', '/platform', LOGGED_IN, { name: 'Mine', config: CONFIG })).status).toBe(403);
        expect((await call('POST', '/platform', AS_ORGANISATION, { name: 'Org', config: CONFIG })).status).toBe(403);
        expect((await call('POST', '/platform', AS_ADMIN, { name: 'Bad', config: 'text' })).status).toBe(400);
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(1);
    });

    it('is refused without a credentialsType, as an own one is', async () => {
        for (const config of [{}, { claims: [] }, { credentialsType: '  ' }, { credentialsType: 5 }]) {
            expect(
                (await call('POST', '/platform', AS_ADMIN, { name: 'A', config })).status,
                JSON.stringify(config)
            ).toBe(400);
        }
        expect(await kept.count()).toBe(0);
    });

    it('is never made by a body that asks for it: the owner is always the caller', async () => {
        await call('POST', '', AS_ADMIN, { name: 'Asked', config: CONFIG, scope: 'platform', ownerId: SYSTEM_OWNER });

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

        expect(await listedNames(LOGGED_IN)).toEqual(['Ana only', 'Shared']);
        expect(await listedNames(AS_SELLER)).toEqual(['Sam only', 'Shared']);
        expect(await listedNames(AS_ORGANISATION)).toEqual(['Shared']);
    });

    it('counts, pages and searches over both, as one list', async () => {
        await platform('Alpha shared');
        await make('Alpha mine');
        await make('Beta mine');

        const response = await call('GET', '?q=alpha&limit=1&sort=name');

        expect(((await response.json()) as View[]).map((template) => template.name)).toEqual(['Alpha mine']);
        expect(response.headers.get('x-total-count')).toBe('2');
    });

    it('searches by name taking the text as plain text', async () => {
        for (const name of ['Read only', 'Any (all)']) {
            await make(name);
        }

        expect(await listedNames(LOGGED_IN, '?q=READ')).toEqual(['Read only']);
        expect(await listedNames(LOGGED_IN, '?q=(all)')).toEqual(['Any (all)']);
        expect(await listedNames(LOGGED_IN, '?q=.*')).toEqual([]);
    });

    it('is read by anybody, and changed or removed only by an administrator', async () => {
        const id = await platform();

        expect(await json(await call('GET', `/${id}`, AS_SELLER))).toMatchObject({
            scope: 'platform',
            editable: false
        });
        expect((await call('PUT', `/${id}`, LOGGED_IN, { name: 'Changed', config: CONFIG })).status).toBe(403);
        expect((await call('DELETE', `/${id}`, LOGGED_IN)).status).toBe(403);
        expect((await call('PUT', `/${id}`, AS_ORGANISATION, { name: 'Changed', config: CONFIG })).status).toBe(403);

        const replaced = await call('PUT', `/${id}`, AS_ADMIN, { name: 'Changed', config: CONFIG });
        expect(await json(replaced)).toMatchObject({ name: 'Changed', version: 2, scope: 'platform' });
        expect((await call('DELETE', `/${id}`, AS_ADMIN)).status).toBe(204);
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(0);
    });

    it('is not changed or removed by anybody when it is read-only, and is not editable for the administrator either', async () => {
        const id = await loaded();

        expect(await json(await call('GET', `/${id}`, AS_ADMIN))).toMatchObject({ readOnly: true, editable: false });
        expect(await json(await call('GET', `/${id}`, LOGGED_IN))).toMatchObject({ readOnly: true, editable: false });
        expect((await call('PUT', `/${id}`, AS_ADMIN, { name: 'Changed', config: CONFIG })).status).toBe(403);
        expect((await call('DELETE', `/${id}`, AS_ADMIN)).status).toBe(403);
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(1);
    });

    it('can be asked for only the platform’s, or only the caller’s own', async () => {
        await platform('Shared');
        await make('Mine', AS_ADMIN);

        expect(await listedNames(AS_ADMIN)).toEqual(['Mine', 'Shared']);
        expect(await listedNames(AS_ADMIN, '?scope=platform')).toEqual(['Shared']);
        expect(await listedNames(AS_ADMIN, '?scope=own')).toEqual(['Mine']);
        expect(await listedNames(LOGGED_IN, '?scope=platform')).toEqual(['Shared']);
        expect((await call('GET', '?scope=somewhere')).status).toBe(400);
    });

    describe('the switch (enabled)', () => {
        it('hides it from everybody but an administrator, who still sees it and can ask for either kind', async () => {
            const id = await platform('Switched');
            await platform('Always on');

            const off = await patch(id, AS_ADMIN, { enabled: false });
            expect(await json(off)).toMatchObject({ enabled: false, scope: 'platform' });

            expect(await listedNames(LOGGED_IN)).toEqual(['Always on']);
            expect((await call('GET', `/${id}`, LOGGED_IN)).status).toBe(404);
            expect(await listedNames(AS_ADMIN)).toEqual(['Always on', 'Switched']);
            expect(await listedNames(AS_ADMIN, '?enabled=true')).toEqual(['Always on']);
            expect(await listedNames(AS_ADMIN, '?enabled=false')).toEqual(['Switched']);
            expect((await call('GET', `/${id}`, AS_ADMIN)).status).toBe(200);
        });

        it('gives it back when it is switched on again, and a user cannot ask for what is off', async () => {
            const id = await platform('Switched');
            await patch(id, AS_ADMIN, { enabled: false });

            expect(await listedNames(LOGGED_IN, '?enabled=false')).toEqual([]);
            await patch(id, AS_ADMIN, { enabled: true });
            expect(await listedNames(LOGGED_IN)).toEqual(['Switched']);
        });

        it('is allowed on a read-only one, and it is not a change of what it holds', async () => {
            const id = await loaded();

            const off = await json(await patch(id, AS_ADMIN, { enabled: false }));

            expect(off).toMatchObject({ enabled: false, readOnly: true, version: 1 });
            expect(await listedNames(LOGGED_IN)).toEqual([]);
        });

        it('does not go up the version of one that an administrator made', async () => {
            const id = await platform();

            expect(await json(await patch(id, AS_ADMIN, { enabled: false }))).toMatchObject({ version: 1 });
            expect(await json(await patch(id, AS_ADMIN, { enabled: true }))).toMatchObject({ version: 1 });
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

    describe('the kinds of credential (types)', () => {
        it('tells a kind of the platform to everybody, together with their own and never somebody else’s', async () => {
            await platform('Shared', 'Shared');
            await make('Mine');
            await call('POST', '', AS_SELLER, { name: 'Sam', config: { credentialsType: 'Sams' } });

            expect(await types(LOGGED_IN)).toEqual(['OperatorCredential', 'Shared']);
            expect(await types(AS_SELLER)).toEqual(['Sams', 'Shared']);
            expect(await types(AS_ORGANISATION)).toEqual(['Shared']);
        });

        it('takes away a kind of the platform that is off for a user, and keeps it for an administrator', async () => {
            const id = await platform('Shared', 'Shared');
            await patch(id, AS_ADMIN, { enabled: false });

            expect(await types(LOGGED_IN)).toEqual([]);
            expect(await types(AS_ADMIN)).toEqual(['Shared']);

            await patch(id, AS_ADMIN, { enabled: true });
            expect(await types(LOGGED_IN)).toEqual(['Shared']);
        });

        it('gives each kind once, and the ones of the platform that are loaded too', async () => {
            await platform('One', 'Same');
            await loaded('Loaded', 'Same');
            await loaded('Other', 'Another');

            expect(await types(LOGGED_IN)).toEqual(['Another', 'Same']);
        });
    });

    it('can have a name that an own template has, but not one that another of the platform has', async () => {
        await make('Same name');

        expect((await call('POST', '/platform', AS_ADMIN, { name: 'Same name', config: CONFIG })).status).toBe(201);
        expect((await call('POST', '/platform', AS_ADMIN, { name: 'same NAME', config: CONFIG })).status).toBe(409);
        expect((await call('POST', '', AS_ADMIN, { name: 'Same name', config: CONFIG })).status).toBe(201);
    });

    it('cannot be acted as: an identity that is the owner of the platform’s templates is refused', async () => {
        await platform();

        for (const [method, path] of [
            ['GET', ''],
            ['POST', ''],
            ['GET', '/x'],
            ['GET', '/types'],
            ['DELETE', '/x']
        ] as const) {
            expect(
                (await call(method, path, AS_PLATFORM, method === 'POST' ? { name: 'A', config: CONFIG } : undefined))
                    .status,
                `${method} ${path}`
            ).toBe(403);
        }
        expect(await kept.count({ ownerId: SYSTEM_OWNER })).toBe(1);
    });
});

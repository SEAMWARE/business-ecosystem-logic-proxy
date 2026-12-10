import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BadGatewayError, DomainError, ForbiddenError } from '../common/domain-error';
import type { AppConfigService } from '../config/app-config.service';
import { FakeUpstream } from '../testing/fake-upstream';
import type { AnalyticsConfig } from './analytics-config';
import type { AnalyticsSettings } from './analytics-settings';
import { GuestTokens } from './guest-token.service';

const superset = new FakeUpstream();
let current: AnalyticsConfig;
let tokens: GuestTokens;

const configFor = (timeoutMs = 2000) =>
    ({
        auth: { roles: { admin: 'admin', customer: 'Buyer', seller: 'Seller', orgAdmin: 'orgAdmin' } },
        analytics: { timeoutMs }
    }) as unknown as AppConfigService;
const user = (roles: string[], ...given: [accessToken?: string]) => {
    const accessToken = given.length === 0 ? 'tok-ana' : given[0];
    return {
        id: 'u1',
        roles: roles.map((name) => ({ name })),
        ...(accessToken === undefined ? {} : { accessToken })
    };
};

beforeAll(async () => {
    await superset.start();
});
afterAll(() => superset.stop());
beforeEach(() => {
    superset.reset();
    superset.answer((res) => superset.json(res, 200, JSON.stringify({ token: 'guest-123' })));
    current = {
        analytics: `http://127.0.0.1:${superset.port}`,
        analyticsEnabled: true,
        analyticsDashboards: [
            { label: 'Spend Analysis', dashboardId: 'dash-all', roles: ['all'] },
            { label: 'Traffic Analysis', dashboardId: 'dash-seller', roles: ['seller'] },
            { label: 'Financial Analysis', dashboardId: 'dash-org', roles: ['orgAdmin'] },
            { label: 'Usage Monitor', dashboardId: 'dash-usage', roles: ['admin', 'orgAdmin'] }
        ],
        analyticsSuperset: { guestTokenPath: '/api/v1/dome/guest_token/' }
    };
    tokens = new GuestTokens({ current: () => Promise.resolve(current) } as unknown as AnalyticsSettings, configFor());
});

describe('GuestTokens: which dashboards', () => {
    it('lists the ones open to all or to a role of the user, in the order they are configured, and resolves the roles by their name here', async () => {
        const ids = async (...roles: string[]) =>
            (await tokens.dashboardsFor(user(roles))).map((dashboard) => dashboard.dashboardId);

        expect(await ids('Buyer')).toEqual(['dash-all']);
        expect(await ids('Seller')).toEqual(['dash-all', 'dash-seller']);
        expect(await ids('orgAdmin')).toEqual(['dash-all', 'dash-org', 'dash-usage']);
        expect(await ids('ADMIN')).toEqual(['dash-all', 'dash-usage']);
        expect(await tokens.dashboardsFor(user(['Buyer']))).toEqual([{ dashboardId: 'dash-all', label: 'Spend Analysis' }]);
    });

    it('gives the token of any dashboard the user can see', async () => {
        expect((await tokens.create(user(['Buyer']), 'dash-all')).dashboardId).toBe('dash-all');
        expect((await tokens.create(user(['orgAdmin']), 'dash-org')).dashboardId).toBe('dash-org');
        expect((await tokens.create(user(['ADMIN']), 'dash-usage')).dashboardId).toBe('dash-usage');
    });

    it('refuses a dashboard the user has no role for, or that does not exist, without asking Superset', async () => {
        await expect(tokens.create(user(['Buyer']), 'dash-usage')).rejects.toBeInstanceOf(ForbiddenError);
        await expect(tokens.create(user(['Seller']), 'dash-org')).rejects.toBeInstanceOf(ForbiddenError);
        await expect(tokens.create(user(['ADMIN']), 'nope')).rejects.toMatchObject({
            status: 404,
            message: 'Analytics dashboard not found'
        });
        expect(superset.seen).toBeUndefined();
    });

    it('lists none while the analytics are off', async () => {
        current = { ...current, analyticsEnabled: false };
        await expect(tokens.dashboardsFor(user(['Buyer']))).rejects.toMatchObject({ status: 403 });
    });
});

describe('GuestTokens: what is asked of Superset', () => {
    it('asks with the token of the user and the dashboard, and gives back the guest token', async () => {
        const created = await tokens.create(user(['Buyer']), 'dash-all');

        expect(created).toEqual({ dashboardId: 'dash-all', token: 'guest-123' });
        expect(superset.seen?.method).toBe('POST');
        expect(superset.seen?.url).toBe('/api/v1/dome/guest_token/');
        expect(superset.seen?.headers['authorization']).toBe('Bearer tok-ana');
        expect(JSON.parse(superset.seen?.body ?? '')).toEqual({ dashboard: 'dash-all' });
    });

    it('answers 403 when the analytics are off, and 500 when Superset is not configured', async () => {
        current = { ...current, analyticsEnabled: false };
        await expect(tokens.create(user(['Buyer']), 'dash-all')).rejects.toMatchObject({
            status: 403,
            message: 'Analytics is disabled'
        });

        current = { ...current, analyticsEnabled: true };
        current = { ...current, analytics: '' };
        await expect(tokens.create(user(['Buyer']), 'dash-all')).rejects.toMatchObject({
            status: 500,
            message: 'Analytics service is not configured'
        });
    });

    it('does not ask Superset for a user who has no access token', async () => {
        await expect(tokens.create(user(['Buyer'], undefined), 'dash-all')).rejects.toBeInstanceOf(
            ForbiddenError
        );
        expect(superset.seen).toBeUndefined();
    });
});

describe('GuestTokens: when Superset fails', () => {
    it('tells a 502 that does not say what Superset said, when it refuses', async () => {
        superset.answer((res) =>
            superset.json(res, 500, JSON.stringify({ message: 'internal detail with token tok-ana' }))
        );
        const failure = await tokens
            .create(user(['Buyer']), 'dash-all')
            .catch((error: unknown) => error as Error);
        expect(failure).toBeInstanceOf(BadGatewayError);
        expect((failure as Error).message).not.toContain('internal detail');
    });

    it('tells a 502 when it answers without a token, and when it cannot be reached', async () => {
        superset.answer((res) => superset.json(res, 200, '{}'));
        await expect(tokens.create(user(['Buyer']), 'dash-all')).rejects.toBeInstanceOf(BadGatewayError);

        current = { ...current, analytics: 'http://127.0.0.1:1' };
        await expect(tokens.create(user(['Buyer']), 'dash-all')).rejects.toBeInstanceOf(BadGatewayError);
    });

    it('does not follow a redirect with the token of the user', async () => {
        superset.answer((res) => {
            res.writeHead(302, { location: 'https://evil.example.org/steal' });
            res.end();
        });
        await expect(tokens.create(user(['Buyer']), 'dash-all')).rejects.toBeInstanceOf(BadGatewayError);
    });

    it('tells a 504 when Superset does not answer in time', async () => {
        const quick = new GuestTokens(
            { current: () => Promise.resolve(current) } as unknown as AnalyticsSettings,
            configFor(100)
        );
        superset.answer(() => undefined);
        const failure = await quick
            .create(user(['Buyer']), 'dash-all')
            .catch((error: unknown) => error as DomainError);
        expect(failure).toMatchObject({ status: 504 });
    });
});

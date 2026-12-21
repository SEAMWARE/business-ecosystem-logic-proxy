import { describe, expect, it } from 'vitest';
import { guestTokenPath, parseAnalyticsConfig, parseDashboards, supersetUrl } from './analytics-config';

const valid = {
    analytics: 'https://superset.example.org/',
    analyticsEnabled: true,
    analyticsDashboards: [
        { label: 'Spend Analysis', dashboardId: 'a1b2', roles: ['all'] },
        { label: 'Usage Monitor', dashboardId: 'e5f6', roles: ['admin'] }
    ],
    analyticsSuperset: { guestTokenPath: '/api/v1/dome/guest_token/' }
};

describe('parseAnalyticsConfig', () => {
    it('accepts the settings, takes the slash off the address and trims what is trimmed', () => {
        expect(
            parseAnalyticsConfig({
                ...valid,
                analyticsDashboards: [
                    valid.analyticsDashboards[0],
                    { label: ' Usage Monitor ', dashboardId: ' e5f6 ', roles: ['admin'] }
                ]
            })
        ).toEqual({
            value: { ...valid, analytics: 'https://superset.example.org' }
        });
    });

    it('says everything that is wrong, not only the first thing', () => {
        const parsed = parseAnalyticsConfig({
            analytics: '',
            analyticsEnabled: 'yes',
            analyticsDashboards: {},
            analyticsSuperset: {}
        });
        expect(parsed).toHaveProperty('errors');
        expect((parsed as { errors: string[] }).errors).toHaveLength(4);
    });

    it('refuses what is not an object, and sections that are not objects', () => {
        expect(parseAnalyticsConfig(null)).toEqual({ errors: ['the body must be an object'] });
        expect(parseAnalyticsConfig([])).toEqual({ errors: ['the body must be an object'] });
        const parsed = parseAnalyticsConfig({ ...valid, analyticsDashboards: {}, analyticsSuperset: 'x' }) as {
            errors: string[];
        };
        expect(parsed.errors).toEqual(['analyticsDashboards must be a list', 'analyticsSuperset must be an object']);
    });

    it('refuses an address that is not a plain http or https place, because the token of every user goes to it', () => {
        for (const bad of [
            'ftp://x.example.org',
            'javascript:alert(1)',
            'https://user:pass@x.example.org',
            'https://x.example.org/?a=1',
            'https://x.example.org/#a',
            'not a url'
        ]) {
            expect(parseAnalyticsConfig({ ...valid, analytics: bad }), bad).toHaveProperty('errors');
        }
        expect(supersetUrl('http://localhost:8088/superset')).toBe('http://localhost:8088/superset');
    });

    it('refuses a path that could go somewhere else, and an id of a dashboard that is not one', () => {
        for (const bad of ['api/v1', '//evil.example.org/x', '/a/../b', '/a/./b', '/a\\b', '/a b', '/a#b', '/a\nb']) {
            expect(guestTokenPath(bad), bad).toBeUndefined();
        }
        expect(guestTokenPath('/api/v1/guest_token/?x=1')).toBe('/api/v1/guest_token/?x=1');
        expect(
            parseAnalyticsConfig({
                ...valid,
                analyticsDashboards: [{ label: 'Usage', dashboardId: 'a/b', roles: ['admin'] }]
            })
        ).toHaveProperty('errors');
    });
});

describe('parseDashboards', () => {
    const entry = { label: 'Spend', dashboardId: 'a', roles: ['seller'] };

    it('keeps the order, and lets "all" stand for every other role', () => {
        expect(
            parseDashboards([
                { ...entry, roles: ['admin', 'seller', 'admin'] },
                { label: 'B', dashboardId: 'b', roles: ['seller', 'all'] }
            ])
        ).toEqual({
            value: [
                { label: 'Spend', dashboardId: 'a', roles: ['admin', 'seller'] },
                { label: 'B', dashboardId: 'b', roles: ['all'] }
            ]
        });
        expect(parseDashboards([])).toEqual({ value: [] });
    });

    it('says what is wrong with each entry', () => {
        const parsed = parseDashboards([
            'x',
            { label: ' ', dashboardId: '', roles: [] },
            entry,
            { ...entry, label: 'Again' },
            { ...entry, dashboardId: 'c', roles: ['root'] }
        ]) as { errors: string[] };
        expect(parsed.errors).toEqual([
            'analyticsDashboards[0] must be an object',
            'analyticsDashboards[1].label is required and must be non-empty',
            'analyticsDashboards[1].dashboardId is required and must be non-empty',
            'analyticsDashboards[1].roles must be a non-empty list',
            'analyticsDashboards[3].dashboardId is duplicated',
            'analyticsDashboards[4].roles contains an unknown role: root'
        ]);
    });

    it('converts the three fixed slots of the previous shape only when it is told to, with one entry for a dashboard in several', () => {
        const legacy = { businessInsightsNonLear: 'n', businessInsightsLear: 'l', usageMonitor: 'l' };
        expect(parseDashboards(legacy)).toEqual({ errors: ['analyticsDashboards must be a list'] });
        expect(parseDashboards(legacy, { allowLegacy: true })).toEqual({
            value: [
                { label: 'Traffic Analysis', dashboardId: 'n', roles: ['seller'] },
                { label: 'Financial Analysis', dashboardId: 'l', roles: ['orgAdmin', 'admin'] }
            ]
        });
        expect(parseDashboards({ usageMonitor: '' }, { allowLegacy: true })).toEqual({ value: [] });
    });
});

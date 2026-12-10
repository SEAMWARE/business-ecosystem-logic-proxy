/** What the portal reads and an administrator saves of the analytics; the shape is the one of v11, but for the dashboards. */
export interface AnalyticsConfig {
    /** Where Superset is. */
    analytics: string;
    analyticsEnabled: boolean;
    analyticsDashboards: AnalyticsDashboards;
    analyticsSuperset: { guestTokenPath: string };
}

/** What a dashboard is open to: everybody, or whoever has one of these roles of the platform (named by the key, not by the name they have there). */
export const DASHBOARD_ROLES = ['all', 'seller', 'orgAdmin', 'admin'] as const;
export type DashboardRole = (typeof DASHBOARD_ROLES)[number];

/** A dashboard of Superset that the portal offers, in the place the list gives it. */
export interface AnalyticsDashboard {
    label: string;
    dashboardId: string;
    roles: DashboardRole[];
}

export type AnalyticsDashboards = AnalyticsDashboard[];

// The three fixed dashboards that v11 and the first v12 kept, as entries of the list that replaces them
const LEGACY_DASHBOARDS: { key: string; label: string; roles: DashboardRole[] }[] = [
    { key: 'businessInsightsNonLear', label: 'Traffic Analysis', roles: ['seller'] },
    { key: 'businessInsightsLear', label: 'Financial Analysis', roles: ['orgAdmin'] },
    { key: 'usageMonitor', label: 'Usage Monitor', roles: ['admin'] }
];

// What an id of a dashboard of Superset is made of (a UUID, or a number): it goes in the body of a request and in no address
export const DASHBOARD_ID = /^[A-Za-z0-9._:-]{1,200}$/;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

/**
 * The address of Superset: an http or https address with no user and no password, and no query or fragment. The token of the user is
 * sent to it, so it must be plainly a place and nothing else.
 */
export const supersetUrl = (value: unknown): string | undefined => {
    const candidate = text(value);
    if (candidate === undefined) {
        return undefined;
    }
    try {
        const url = new URL(candidate);
        const plain =
            (url.protocol === 'http:' || url.protocol === 'https:') &&
            url.username === '' &&
            url.password === '' &&
            url.search === '' &&
            url.hash === '';
        return plain ? candidate.replace(/\/+$/, '') : undefined;
    } catch {
        return undefined;
    }
};

const hasUnsafePathCharacter = (value: string): boolean => {
    for (let at = 0; at < value.length; at++) {
        const code = value.charCodeAt(at);
        if (code <= 0x20 || code === 0x7f || code === 0x5c || code === 0x23) {
            return true;
        }
    }
    return false;
};

/** The path of the guest token endpoint: absolute, with no dot segments, no backslash and nothing that is not printable. */
export const guestTokenPath = (value: unknown): string | undefined => {
    const candidate = text(value);
    if (
        candidate === undefined ||
        !candidate.startsWith('/') ||
        candidate.startsWith('//') ||
        hasUnsafePathCharacter(candidate)
    ) {
        return undefined;
    }
    return candidate
        .split('?')[0]
        ?.split('/')
        .some((segment) => segment === '..' || segment === '.') === true
        ? undefined
        : candidate;
};

const isLegacyDashboards = (value: unknown): value is Record<string, unknown> => isRecord(value);

const convertLegacyDashboards = (legacy: Record<string, unknown>): AnalyticsDashboards => {
    const dashboards: AnalyticsDashboards = [];
    for (const slot of LEGACY_DASHBOARDS) {
        const dashboardId = text(legacy[slot.key]);
        if (dashboardId === undefined) {
            continue;
        }
        // The same dashboard may have been given to several slots: it is then one entry, open to all their roles
        const existing = dashboards.find((dashboard) => dashboard.dashboardId === dashboardId);
        if (existing === undefined) {
            dashboards.push({ label: slot.label, dashboardId, roles: [...slot.roles] });
        } else {
            existing.roles.push(...slot.roles.filter((role) => !existing.roles.includes(role)));
        }
    }
    return dashboards;
};

/**
 * The list of dashboards, checked: the value, or everything that is wrong with it. With `allowLegacy` the three fixed slots of the
 * previous shape are also accepted and converted, so that what was saved before the list existed still loads.
 */
export const parseDashboards = (
    value: unknown,
    options: { allowLegacy?: boolean } = {}
): { value: AnalyticsDashboards } | { errors: string[] } => {
    if (options.allowLegacy === true && isLegacyDashboards(value)) {
        return { value: convertLegacyDashboards(value) };
    }
    if (!Array.isArray(value)) {
        return { errors: ['analyticsDashboards must be a list'] };
    }
    const errors: string[] = [];
    const dashboards: AnalyticsDashboards = [];
    const seen = new Set<string>();
    value.forEach((entry: unknown, index) => {
        const at = `analyticsDashboards[${index}]`;
        if (!isRecord(entry)) {
            errors.push(`${at} must be an object`);
            return;
        }
        const label = text(entry['label']);
        if (label === undefined) {
            errors.push(`${at}.label is required and must be non-empty`);
        }
        const dashboardId = text(entry['dashboardId']);
        if (dashboardId === undefined) {
            errors.push(`${at}.dashboardId is required and must be non-empty`);
        } else if (!DASHBOARD_ID.test(dashboardId)) {
            errors.push(`${at}.dashboardId has characters that an id of a dashboard does not have`);
        } else if (seen.has(dashboardId)) {
            errors.push(`${at}.dashboardId is duplicated`);
        } else {
            seen.add(dashboardId);
        }
        const roles: DashboardRole[] = [];
        if (!Array.isArray(entry['roles']) || entry['roles'].length === 0) {
            errors.push(`${at}.roles must be a non-empty list`);
        } else {
            for (const role of entry['roles'] as unknown[]) {
                const known = DASHBOARD_ROLES.find((candidate) => candidate === role);
                if (known === undefined) {
                    errors.push(`${at}.roles contains an unknown role: ${String(role)}`);
                } else if (!roles.includes(known)) {
                    roles.push(known);
                }
            }
        }
        if (label !== undefined && dashboardId !== undefined) {
            // 'all' already includes every other role
            dashboards.push({ label, dashboardId, roles: roles.includes('all') ? ['all'] : roles });
        }
    });
    return errors.length > 0 ? { errors } : { value: dashboards };
};

/** What an administrator sends, checked: the value, or everything that is wrong with it. */
export const parseAnalyticsConfig = (
    body: unknown,
    options: { allowLegacy?: boolean } = {}
): { value: AnalyticsConfig } | { errors: string[] } => {
    const errors: string[] = [];
    if (!isRecord(body)) {
        return { errors: ['the body must be an object'] };
    }

    const analytics = supersetUrl(body['analytics']);
    if (analytics === undefined) {
        errors.push('analytics is required and must be an http or https address with no user, query or fragment');
    }
    if (typeof body['analyticsEnabled'] !== 'boolean') {
        errors.push('analyticsEnabled is required and must be a boolean');
    }

    const dashboards = parseDashboards(body['analyticsDashboards'], options);
    if ('errors' in dashboards) {
        errors.push(...dashboards.errors);
    }

    const superset = body['analyticsSuperset'];
    let path: string | undefined;
    if (!isRecord(superset)) {
        errors.push('analyticsSuperset must be an object');
    } else {
        path = guestTokenPath(superset['guestTokenPath']);
        if (path === undefined) {
            errors.push(
                'analyticsSuperset.guestTokenPath is required and must be an absolute path with no dot segments'
            );
        }
    }

    if (errors.length > 0 || analytics === undefined || path === undefined || !('value' in dashboards)) {
        return { errors };
    }
    return {
        value: {
            analytics,
            analyticsEnabled: body['analyticsEnabled'] as boolean,
            analyticsDashboards: dashboards.value,
            analyticsSuperset: { guestTokenPath: path }
        }
    };
};

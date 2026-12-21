import { Injectable, Logger } from '@nestjs/common';
import { BadGatewayError, DomainError, ForbiddenError, NotFoundError } from '../common/domain-error';
import { AppConfigService } from '../config/app-config.service';
import type { UpstreamUser } from '../tmf/upstream-headers';
import { guestTokenPath, supersetUrl, type AnalyticsDashboard } from './analytics-config';
import { AnalyticsSettings } from './analytics-settings';
import { outboundFetch } from '../http-client/outbound-fetch';
import { hasRole } from '../auth/access/roles';

/**
 * The dashboards of Superset that the portal embeds, and the token with which it does. Superset is asked with the access token of the
 * user, which is the one that says who they are there; which dashboards a user may see depends on their roles in the platform.
 */
@Injectable()
export class GuestTokens {
    private readonly logger = new Logger(GuestTokens.name);

    constructor(
        private readonly settings: AnalyticsSettings,
        private readonly config: AppConfigService
    ) {}

    /** The dashboards the user can see, in the order they are configured. */
    async dashboardsFor(user: UpstreamUser): Promise<{ dashboardId: string; label: string }[]> {
        const current = await this.settings.current();
        if (!current.analyticsEnabled) {
            throw new ForbiddenError('Analytics is disabled');
        }
        return current.analyticsDashboards
            .filter((dashboard) => this.canAccess(user, dashboard))
            .map(({ dashboardId, label }) => ({ dashboardId, label }));
    }

    async create(user: UpstreamUser, dashboardId: string): Promise<{ dashboardId: string; token: string }> {
        const current = await this.settings.current();
        if (!current.analyticsEnabled) {
            throw new ForbiddenError('Analytics is disabled');
        }
        const dashboard = current.analyticsDashboards.find((entry) => entry.dashboardId === dashboardId);
        if (dashboard === undefined) {
            throw new NotFoundError('Analytics dashboard not found');
        }
        if (!this.canAccess(user, dashboard)) {
            throw new ForbiddenError('You are not authorized to access this dashboard');
        }
        const base = supersetUrl(current.analytics);
        const path = guestTokenPath(current.analyticsSuperset.guestTokenPath);
        if (base === undefined || path === undefined) {
            throw new DomainError('Analytics service is not configured', 500);
        }
        if (user.accessToken === undefined || user.accessToken === '') {
            throw new ForbiddenError('You need an access token to see the analytics');
        }
        return { dashboardId, token: await this.ask(`${base}${path}`, dashboardId, user.accessToken) };
    }

    /** Open to everybody, or to whoever has any of its roles; a key of role is resolved to the name the role has in this platform. */
    private canAccess(user: UpstreamUser, dashboard: AnalyticsDashboard): boolean {
        const { roles } = this.config.auth;
        return dashboard.roles.some((key) => {
            if (key === 'all') {
                return true;
            }
            const name = roles[key];
            return name !== '' && hasRole(user.roles, name);
        });
    }

    private async ask(url: string, dashboardId: string, accessToken: string): Promise<string> {
        let response: Response;
        try {
            response = await outboundFetch('analytics', url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json',
                    authorization: `Bearer ${accessToken}`
                },
                body: JSON.stringify({ dashboard: dashboardId }),
                // A redirect would take the token of the user to another place
                redirect: 'manual',
                signal: AbortSignal.timeout(this.config.analytics.timeoutMs)
            });
        } catch (error) {
            if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                this.logger.warn('The analytics service did not answer in time');
                throw new DomainError('The analytics service did not answer in time', 504);
            }
            this.logger.warn('The analytics service could not be reached');
            throw new BadGatewayError('It was not possible to generate the analytics guest token');
        }
        if (!response.ok) {
            // What it says is not for the client: it may carry the token or the structure of the service
            this.logger.warn({ statusCode: response.status }, 'The analytics service did not give a guest token');
            throw new BadGatewayError('It was not possible to generate the analytics guest token');
        }
        const body: unknown = await response.json().catch(() => undefined);
        const token = typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : undefined;
        if (typeof token !== 'string' || token === '') {
            throw new BadGatewayError('Superset guest token not found in response');
        }
        return token;
    }
}

import { All, Body, Controller, Get, HttpCode, Post, Req, UseInterceptors } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { DomainError, NotFoundError } from '../common/domain-error';
import { JsonObjectBodyPipe } from '../tmf/json-body.pipe';
import { BodyTextInterceptor } from '../tmf/body-text.interceptor';
import { GuestTokens } from './guest-token.service';
import { requireUser } from '../auth/access/current-user';

const guestTokenForm = z.object({ dashboardId: z.string().trim().min(1) });

/** The dashboards of the analytics that who is logged in can see, and the token to embed one of them. Anything else under /analytics is closed. */
@UseInterceptors(BodyTextInterceptor)
@Controller('analytics')
export class AnalyticsController {
    constructor(private readonly tokens: GuestTokens) {}

    @Post('guest-token')
    @HttpCode(200)
    async guestToken(
        @Body(JsonObjectBodyPipe) body: string,
        @Req() req: Request
    ): Promise<{ dashboardId: string; token: string }> {
        const form = guestTokenForm.safeParse(JSON.parse(body));
        if (!form.success) {
            throw new DomainError('A dashboardId is required', 400);
        }
        // The route is private, so the authentication has put the user there
        return this.tokens.create(requireUser(req), form.data.dashboardId);
    }

    /** The dashboards that the user can see, which are the tabs of the portal. */
    @Get('dashboards')
    dashboards(@Req() req: Request): Promise<{ dashboardId: string; label: string }[]> {
        return this.tokens.dashboardsFor(requireUser(req));
    }

    @All(['', '{*path}'])
    closed(): never {
        throw new NotFoundError('Not found');
    }
}

import { All, Body, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { ForbiddenError, NotFoundError } from '../common/domain-error';
import { hasRole } from '../auth/access/roles';
import type { AppConfigService } from '../config/app-config.service';
import { SYSTEM_OWNER } from './system-owner';
import type { Acting } from './template.service';
import type { Page } from '../persistence/page';
import { AdministratorGuard } from '../tmf/administrator.guard';
import { JsonObjectBodyPipe } from '../tmf/json-body.pipe';
import { parseRequest } from '../tmf/schemas/parse';
import { requireUser } from '../auth/access/current-user';

/**
 * The owner of what a request makes or reads: who it acts as. The route is private, so the authentication has put the user there. Nobody
 * acts as the platform: an identity that is the owner of its templates is refused, whatever the way it got there.
 */
export const ownerOf = (req: Request): string => {
    const id = requireUser(req).id;
    if (id === SYSTEM_OWNER) {
        throw new ForbiddenError('This identity cannot be used to manage templates');
    }
    return id;
};

/** What the controller asks of the service of its kind. */
export interface TemplateOperations<Form, ListQuery, View> {
    list(acting: Acting, query: ListQuery): Promise<Page<View>>;
    get(acting: Acting, id: string): Promise<View>;
    create(acting: Acting, form: Form): Promise<View>;
    createForPlatform(acting: Acting, form: Form): Promise<View>;
    setEnabled(acting: Acting, id: string, enabled: boolean): Promise<View>;
    replace(acting: Acting, id: string, form: Form): Promise<View>;
    remove(acting: Acting, id: string): Promise<void>;
}

/** What switches a template of the platform on or off. */
const enabledForm = z.object({ enabled: z.boolean() });

/**
 * The routes that every kind of template has, the same for all: a page of the list, one template, make, replace whole and remove, and for the platform's templates make one and switch one. The
 * template is private to its owner. A kind extends this, names its route and feature with `@Controller` and `@RequireFeature`, and says
 * how a form and a list query look; what it adds (a route of its own) goes in its class, so it comes before `:id` and not after it.
 * It also puts `@UseInterceptors(BodyTextInterceptor, PageHeaderInterceptor)` on its class, which is what reads the body as text
 * and sends the total of the list in `X-Total-Count`.
 */
export abstract class TemplateController<Form, ListQuery, View> {
    protected abstract readonly formSchema: z.ZodType<Form>;
    protected abstract readonly listQuerySchema: z.ZodType<ListQuery>;

    /** @param config Given by a kind that has templates of the platform, so that who is an administrator is known; without it nobody is. */
    protected constructor(
        protected readonly templates: TemplateOperations<Form, ListQuery, View>,
        private readonly config?: AppConfigService
    ) {}

    /** Who makes the request: the identity it acts as and, for a kind with templates of the platform, whether it is an administrator. */
    protected actingOf(req: Request): Acting {
        const ownerId = ownerOf(req);
        return this.config === undefined
            ? ownerId
            : { ownerId, admin: hasRole(requireUser(req).roles, this.config.auth.roles.admin) };
    }

    /** One page, as `limit`, `offset`, `sort` and the filters of the kind ask; the interceptor puts how many there are in all in `X-Total-Count`. */
    @Get()
    async list(@Req() req: Request, @Query() query: Record<string, unknown>): Promise<Page<View>> {
        return this.templates.list(
            this.actingOf(req),
            parseRequest(this.listQuerySchema, query, 'Validation failed') as ListQuery
        );
    }

    @Get(':id')
    get(@Req() req: Request, @Param('id') id: string): Promise<View> {
        return this.templates.get(this.actingOf(req), id);
    }

    @Post()
    @HttpCode(201)
    async create(@Req() req: Request, @Body(JsonObjectBodyPipe) body: string): Promise<View> {
        return this.templates.create(
            this.actingOf(req),
            parseRequest(this.formSchema, JSON.parse(body), 'Validation failed') as Form
        );
    }

    @Put(':id')
    async replace(@Req() req: Request, @Param('id') id: string, @Body(JsonObjectBodyPipe) body: string): Promise<View> {
        return this.templates.replace(
            this.actingOf(req),
            id,
            parseRequest(this.formSchema, JSON.parse(body), 'Validation failed') as Form
        );
    }

    @Delete(':id')
    @HttpCode(204)
    remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
        return this.templates.remove(this.actingOf(req), id);
    }

    /**
     * Makes a template of the platform (the same body as to make one of one's own): only an administrator, and the guard answers before the
     * body is read. It is a route of its own so that what an administrator may do is not decided by a field of the body.
     */
    @Post('platform')
    @HttpCode(201)
    @UseGuards(AdministratorGuard)
    async createForPlatform(@Req() req: Request, @Body(JsonObjectBodyPipe) body: string): Promise<View> {
        return this.templates.createForPlatform(
            this.actingOf(req),
            parseRequest(this.formSchema, JSON.parse(body), 'Validation failed') as Form
        );
    }

    /** Switches a template of the platform on or off for everybody; only an administrator (the guard answers before the body is read). */
    @Patch(':id/enabled')
    @UseGuards(AdministratorGuard)
    async setEnabled(
        @Req() req: Request,
        @Param('id') id: string,
        @Body(JsonObjectBodyPipe) body: string
    ): Promise<View> {
        const { enabled } = parseRequest(enabledForm, JSON.parse(body), 'Validation failed');
        return this.templates.setEnabled(this.actingOf(req), id, enabled);
    }

    // Nothing else is under the route of the kind
    @All(['', '{*path}'])
    closed(): never {
        throw new NotFoundError('Not found');
    }
}

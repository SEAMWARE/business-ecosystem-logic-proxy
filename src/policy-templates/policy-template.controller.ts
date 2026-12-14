import { All, Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Request } from 'express';
import { hasRole } from '../auth/access/roles';
import { requireUser } from '../auth/access/current-user';
import { NotFoundError } from '../common/domain-error';
import { PageHeaderInterceptor } from '../common/paging/page-header.interceptor';
import { AppConfigService } from '../config/app-config.service';
import { RequireFeature } from '../features/require-feature';
import type { Page } from '../persistence/page';
import { AdministratorGuard } from '../tmf/administrator.guard';
import { BodyTextInterceptor } from '../tmf/body-text.interceptor';
import { JsonObjectBodyPipe } from '../tmf/json-body.pipe';
import { parseRequest } from '../tmf/schemas/parse';
import {
    policyTemplateForm,
    policyTemplateListQuery,
    type PolicyTemplateForm,
    type PolicyTemplateView
} from './policy-template-form';
import { PolicyTemplateReaderGuard } from './policy-template-reader.guard';
import { PolicyTemplateService, type PolicyCaller } from './policy-template.service';

/**
 * The templates of ODRL policy (the predefined policies), which are the contract manager's. A seller or an administrator reads them (a buyer does not); only an administrator
 * makes, replaces or removes one, because nobody owns them. Only while the feature is on; anything else under it is closed.
 */
@RequireFeature('policyTemplates')
@UseInterceptors(BodyTextInterceptor, PageHeaderInterceptor)
@Controller('policyTemplates')
export class PolicyTemplateController {
    constructor(
        private readonly policies: PolicyTemplateService,
        private readonly config: AppConfigService
    ) {}

    private callerOf(req: Request): PolicyCaller {
        return { req, admin: hasRole(requireUser(req).roles, this.config.auth.roles.admin) };
    }

    /** One page, as `limit` and `offset` ask; the interceptor puts how many are known in `X-Total-Count`. */
    @Get()
    @UseGuards(PolicyTemplateReaderGuard)
    list(@Req() req: Request, @Query() query: Record<string, unknown>): Promise<Page<PolicyTemplateView>> {
        return this.policies.list(this.callerOf(req), parseRequest(policyTemplateListQuery, query, 'Validation failed'));
    }

    @Get(':id')
    @UseGuards(PolicyTemplateReaderGuard)
    get(@Req() req: Request, @Param('id') id: string): Promise<PolicyTemplateView> {
        return this.policies.get(this.callerOf(req), id);
    }

    @Post()
    @HttpCode(201)
    @UseGuards(AdministratorGuard)
    create(@Req() req: Request, @Body(JsonObjectBodyPipe) body: string): Promise<PolicyTemplateView> {
        return this.policies.create(this.callerOf(req), this.formOf(body));
    }

    @Put(':id')
    @UseGuards(AdministratorGuard)
    replace(@Req() req: Request, @Param('id') id: string, @Body(JsonObjectBodyPipe) body: string): Promise<PolicyTemplateView> {
        return this.policies.replace(this.callerOf(req), id, this.formOf(body));
    }

    @Delete(':id')
    @HttpCode(204)
    @UseGuards(AdministratorGuard)
    remove(@Req() req: Request, @Param('id') id: string): Promise<void> {
        return this.policies.remove(this.callerOf(req), id);
    }

    // Nothing else is under the route
    @All(['', '{*path}'])
    closed(): never {
        throw new NotFoundError('Not found');
    }

    private formOf(body: string): PolicyTemplateForm {
        return parseRequest(policyTemplateForm, JSON.parse(body), 'Validation failed');
    }
}

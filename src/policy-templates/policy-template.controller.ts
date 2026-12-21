import {
    All,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    Param,
    Post,
    Put,
    Query,
    Req,
    UseGuards,
    UseInterceptors
} from '@nestjs/common';
import type { Request } from 'express';
import { hasRole } from '../auth/access/roles';
import { requireUser } from '../auth/access/current-user';
import { DomainError, NotFoundError } from '../common/domain-error';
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
    localQuery,
    policyTemplateListQuery,
    type PolicyTemplateForm,
    type PolicyTemplateView
} from './policy-template-form';
import { policyValidationForm, MAX_VALIDATION_CHARS } from './policy-validation-form';
import { PolicyValidationService } from './policy-validation.service';
import { PolicyTemplateReaderGuard } from './policy-template-reader.guard';
import { PolicyTemplateService, type PolicyCaller } from './policy-template.service';

/**
 * The templates of ODRL policy (the predefined policies), which are the contract manager's. A seller or an administrator reads them (a buyer
 * does not); only an administrator makes, replaces or removes one, because nobody owns them. Besides them, what the policy editor asks:
 * the mappings and the validation, for the same two roles. Only while the feature is on; anything else under it is closed.
 */
@RequireFeature('policyTemplates')
@UseInterceptors(BodyTextInterceptor, PageHeaderInterceptor)
@Controller('policyTemplates')
export class PolicyTemplateController {
    constructor(
        private readonly policies: PolicyTemplateService,
        private readonly validation: PolicyValidationService,
        private readonly config: AppConfigService
    ) {}

    private callerOf(req: Request): PolicyCaller {
        return { req, admin: hasRole(requireUser(req).roles, this.config.auth.roles.admin) };
    }

    /** One page, as `limit` and `offset` ask; the interceptor puts how many are known in `X-Total-Count`. */
    @Get()
    @UseGuards(PolicyTemplateReaderGuard)
    list(@Req() req: Request, @Query() query: Record<string, unknown>): Promise<Page<PolicyTemplateView>> {
        return this.policies.list(
            this.callerOf(req),
            parseRequest(policyTemplateListQuery, query, 'Validation failed')
        );
    }

    /** What a policy can use (the actions, operators…), for the policy editor. It has to come before `:id`. */
    @Get('mappings')
    @UseGuards(PolicyTemplateReaderGuard)
    mappings(@Req() req: Request, @Query() query: Record<string, unknown>): Promise<Record<string, unknown>> {
        return this.validation.mappings(req, this.localOf(query));
    }

    /** Whether a policy works against a test input; nothing is stored. A policy that is not allowed is an answer, not an error. */
    @Post('validate')
    @HttpCode(200)
    @UseGuards(PolicyTemplateReaderGuard)
    validate(
        @Req() req: Request,
        @Query() query: Record<string, unknown>,
        @Body(JsonObjectBodyPipe) body: string
    ): Promise<Record<string, unknown>> {
        if (body.length > MAX_VALIDATION_CHARS) {
            throw new DomainError(`The validation is too long (at most ${MAX_VALIDATION_CHARS} characters)`, 413);
        }
        return this.validation.validate(
            req,
            parseRequest(policyValidationForm, JSON.parse(body), 'Validation failed'),
            this.localOf(query)
        );
    }

    @Get(':id')
    @UseGuards(PolicyTemplateReaderGuard)
    get(
        @Req() req: Request,
        @Param('id') id: string,
        @Query() query: Record<string, unknown>
    ): Promise<PolicyTemplateView> {
        return this.policies.get(this.callerOf(req), id, this.localOf(query));
    }

    @Post()
    @HttpCode(201)
    @UseGuards(AdministratorGuard)
    create(@Req() req: Request, @Body(JsonObjectBodyPipe) body: string): Promise<PolicyTemplateView> {
        return this.policies.create(this.callerOf(req), this.formOf(body));
    }

    @Put(':id')
    @UseGuards(AdministratorGuard)
    replace(
        @Req() req: Request,
        @Param('id') id: string,
        @Body(JsonObjectBodyPipe) body: string
    ): Promise<PolicyTemplateView> {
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

    private localOf(query: Record<string, unknown>): boolean {
        return parseRequest(localQuery, query, 'Validation failed').local;
    }

    private formOf(body: string): PolicyTemplateForm {
        return parseRequest(policyTemplateForm, JSON.parse(body), 'Validation failed');
    }
}

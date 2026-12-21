import {
    All,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    Param,
    Post,
    Req,
    Res,
    UseGuards,
    UseInterceptors
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { NotFoundError } from '../common/domain-error';
import { AdministratorGuard } from '../tmf/administrator.guard';
import { BodyTextInterceptor } from '../tmf/body-text.interceptor';
import { JsonObjectBodyPipe } from '../tmf/json-body.pipe';
import { ResourceIdPipe } from '../tmf/resource-id.pipe';
import { RequireFeature } from '../features/require-feature';
import { ComplianceService } from './compliance.service';

/**
 * The compliance certificate of a product, which its seller asks for, whose state the seller reads and which an administrator can cancel
 * when it is stuck. Anything else under /compliance is closed.
 */
@RequireFeature('compliance')
@UseInterceptors(BodyTextInterceptor)
@Controller('compliance')
export class ComplianceController {
    constructor(private readonly compliance: ComplianceService) {}

    @Post('certificate')
    @HttpCode(200)
    async certificate(
        @Body(JsonObjectBodyPipe) body: string,
        @Req() req: Request,
        @Res({ passthrough: true }) res: Response
    ): Promise<unknown> {
        const result = await this.compliance.requestCertificate(req, body);
        res.status(result.status);
        return result.body;
    }

    @Get('certificate/:specId')
    status(
        @Param('specId', ResourceIdPipe) specId: string,
        @Req() req: Request
    ): Promise<{ specId: string; inProgress: boolean; requestedAt?: Date }> {
        return this.compliance.status(req, specId);
    }

    @UseGuards(AdministratorGuard)
    @Delete('certificate/:specId')
    @HttpCode(204)
    cancel(@Param('specId', ResourceIdPipe) specId: string): Promise<void> {
        return this.compliance.cancel(specId);
    }

    @All(['', '{*path}'])
    closed(): never {
        throw new NotFoundError('Not found');
    }
}

import { All, Body, Controller, Delete, Get, Param, Patch, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import type { Request, Response } from 'express';
import { BodyTextInterceptor } from '../body-text.interceptor';
import { OptionalAuth } from '../../auth/public.decorator';
import { NotFoundError } from '../../common/domain-error';
import { JsonBodyPipe } from '../json-body.pipe';
import { ResourceIdPipe } from '../resource-id.pipe';
import { ResourceSpecifications } from './resource-specifications';

/**
 * The resource specifications of the resource catalog, as far as the portal uses them (see `Specifications` for the rules).
 * Everything else under /resource is closed here.
 */
@UseInterceptors(BodyTextInterceptor)
@Controller('resource')
export class ResourceController {
    constructor(private readonly specifications: ResourceSpecifications) {}

    @Get('resourceSpecification')
    list(@Req() req: Request, @Res() res: Response): Promise<void> {
        return this.specifications.list(req, res);
    }

    @OptionalAuth()
    @Get('resourceSpecification/:id')
    read(@Param('id', ResourceIdPipe) id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
        return this.specifications.read(req, res, id);
    }

    @Post('resourceSpecification')
    create(@Body(JsonBodyPipe) body: string, @Req() req: Request, @Res() res: Response): Promise<void> {
        return this.specifications.create(req, res, body);
    }

    @Patch('resourceSpecification/:id')
    update(
        @Param('id', ResourceIdPipe) id: string,
        @Body(JsonBodyPipe) body: string,
        @Req() req: Request,
        @Res() res: Response
    ): Promise<void> {
        return this.specifications.update(req, res, id, body);
    }

    @Delete('resourceSpecification/:id')
    retire(@Param('id', ResourceIdPipe) id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
        return this.specifications.retire(req, res, id);
    }

    @All(['', '{*path}'])
    closed(): never {
        throw new NotFoundError('Not found');
    }
}

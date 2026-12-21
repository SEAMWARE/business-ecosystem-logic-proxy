import { Controller, Get, Header, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ResourceIdPipe } from '../resource-id.pipe';
import { Offerings } from './offerings';

/** The route of the portal that tells a seller whether an offering of theirs can be launched and, when it cannot, what stops it. Private, as everything is unless it says otherwise. */
@Controller('offering')
export class OfferingLaunchController {
    constructor(private readonly offerings: Offerings) {}

    @Header('Cache-Control', 'no-store')
    @Get(':id/launch')
    check(
        @Param('id', ResourceIdPipe) id: string,
        @Req() req: Request
    ): Promise<{ canBeLaunched: boolean; errors: readonly string[] }> {
        return this.offerings.launchCheck(req, id);
    }
}

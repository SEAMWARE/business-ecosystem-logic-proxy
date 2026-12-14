import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { hasRole } from '../auth/access/roles';
import { ForbiddenError } from '../common/domain-error';
import { AppConfigService } from '../config/app-config.service';

/** Whoever reads the templates: a seller or an administrator. A buyer does not. */
@Injectable()
export class PolicyTemplateReaderGuard implements CanActivate {
    constructor(private readonly config: AppConfigService) {}

    canActivate(context: ExecutionContext): boolean {
        const { seller, admin } = this.config.auth.roles;
        const roles = context.switchToHttp().getRequest<Request>().user?.roles;
        if (hasRole(roles, seller) || hasRole(roles, admin)) {
            return true;
        }
        throw new ForbiddenError('You are not allowed to access this resource');
    }
}

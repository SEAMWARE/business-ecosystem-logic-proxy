import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AppConfigService } from '../../config/app-config.service';
import { FileGuards } from '../../files/file-guards';
import { ChargingAssets } from '../charging-assets';
import { OwnedResources } from '../owned-resources';
import { SellerParties } from '../seller-parties';
import { Specifications, type SpecificationApi, type Undo } from '../specification/specifications';
import { TmfProxy } from '../tmf-proxy';

export const SERVICE_SPECIFICATIONS: SpecificationApi = {
    upstream: 'tmforum.service',
    collection: 'serviceSpecification',
    dependents: {
        upstream: 'tmforum.catalog',
        path: '/productSpecification',
        field: 'serviceSpecification.id',
        noun: 'product specs'
    },
    noun: 'Service spec',
    messages: {
        list: 'You are not authorized to list the service specs',
        read: 'Unauthorized to read a service spec that is not launched',
        create: 'Unauthorized to create non-owned/non-seller service specs',
        update: 'Unauthorized to update non-owned/non-seller services',
        missing: 'The required service does not exist',
        retireInUse: () => 'Cannot retire a service spec without retiring all service specs linked with it'
    }
};

/**
 * The service specifications. The portal writes the one of a dataset like any other; what the proxy adds is that a file it points at has
 * to be one of the seller's, because the policy of the product grants reading that file, and that the charging backend (which runs the
 * plugin of a service type) checks it before it is written and is told once it was.
 */
@Injectable()
export class ServiceSpecifications extends Specifications {
    constructor(
        proxy: TmfProxy,
        owned: OwnedResources,
        config: AppConfigService,
        sellers: SellerParties,
        private readonly files: FileGuards,
        private readonly charging: ChargingAssets
    ) {
        super(proxy, owned, config, sellers, SERVICE_SPECIFICATIONS);
    }

    protected override async beforeCreate(
        req: Request,
        specification: Record<string, unknown>
    ): Promise<Undo | undefined> {
        await this.files.checkServiceSpecFiles(specification, partyOf(req));
        await this.charging.validateService(req, 'create', specification);
        return undefined;
    }

    protected override async afterCreate(req: Request, created: Record<string, unknown>): Promise<void> {
        await this.charging.postWriteService(req, 'post-create', created);
    }

    protected override async afterUpdate(req: Request, updated: Record<string, unknown>): Promise<void> {
        await this.charging.postWriteService(req, 'post-update', updated);
    }

    protected override async beforeUpdate(
        req: Request,
        _id: string,
        current: Record<string, unknown>,
        changes: Record<string, unknown>
    ): Promise<Undo | undefined> {
        await this.files.checkServiceSpecFiles(changes, partyOf(req));
        await this.charging.validateService(req, 'update', this.proposed(current, changes));
        return undefined;
    }
}

const partyOf = (req: Request): string | undefined => req.user?.partyId;

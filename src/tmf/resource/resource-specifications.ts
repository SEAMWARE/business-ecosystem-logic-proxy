import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AppConfigService } from '../../config/app-config.service';
import { ChargingAssets } from '../charging-assets';
import { OwnedResources } from '../owned-resources';
import { SellerParties } from '../seller-parties';
import { Specifications, type Reference, type SpecificationApi, type Undo } from '../specification/specifications';
import { TmfProxy } from '../tmf-proxy';

export const RESOURCE_SPECIFICATIONS: SpecificationApi = {
    upstream: 'tmforum.resource',
    collection: 'resourceSpecification',
    dependents: {
        upstream: 'tmforum.catalog',
        path: '/productSpecification',
        field: 'resourceSpecification.id',
        noun: 'product specs'
    },
    noun: 'Resource spec',
    messages: {
        list: 'You are not authorized to list the resource specs',
        read: 'Unauthorized to read a resource spec that is not launched',
        create: 'Unauthorized to create non-owned/non-seller resource specs',
        update: 'Unauthorized to update non-owned/non-seller resource specs',
        missing: 'The required resource does not exist',
        retireInUse: () => 'Cannot retire a resource spec without retiring all product specs linked with it'
    }
};

/**
 * The resource specifications of the resource catalog. The charging backend, which runs the plugin of a resource type, checks one
 * before it is written and is told once it was (see `Specifications` for the rest of the rules).
 */
@Injectable()
export class ResourceSpecifications extends Specifications {
    constructor(
        proxy: TmfProxy,
        owned: OwnedResources,
        config: AppConfigService,
        sellers: SellerParties,
        private readonly charging: ChargingAssets
    ) {
        super(proxy, owned, config, sellers, RESOURCE_SPECIFICATIONS);
    }

    /** A resource that is used by a product or by a service spec is not deleted. */
    protected override async references(req: Request, id: string): Promise<Reference[]> {
        return [
            ...(await super.references(req, id)),
            {
                upstream: 'tmforum.service',
                path: '/serviceSpecification',
                query: `resourceSpecification.id=${encodeURIComponent(id)}`,
                noun: 'service specs'
            }
        ];
    }

    protected override async beforeCreate(
        req: Request,
        specification: Record<string, unknown>
    ): Promise<Undo | undefined> {
        await this.charging.validateResource(req, 'create', specification);
        return undefined;
    }

    protected override async beforeUpdate(
        req: Request,
        _id: string,
        current: Record<string, unknown>,
        changes: Record<string, unknown>
    ): Promise<Undo | undefined> {
        await this.charging.validateResource(req, 'update', this.proposed(current, changes));
        return undefined;
    }

    protected override async afterCreate(req: Request, created: Record<string, unknown>): Promise<void> {
        await this.charging.postWriteResource(req, 'post-create', created);
    }

    protected override async afterUpdate(req: Request, updated: Record<string, unknown>): Promise<void> {
        await this.charging.postWriteResource(req, 'post-update', updated);
    }
}

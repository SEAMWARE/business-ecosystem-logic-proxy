import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BadGatewayError, DomainError, ForbiddenError } from '../../common/domain-error';
import { AppConfigService } from '../../config/app-config.service';
import type { UpstreamName } from '../../config/upstream-names';
import { ChargingAssets } from '../charging-assets';
import { DiscardHooks } from '../discard-hooks';
import { OwnedResources } from '../owned-resources';
import { isRecord, isRelatedAs } from '../related-party';
import { isResourceId } from '../resource-id.pipe';
import { pagination, queryParams } from '../schemas/pagination';
import { parseRequest } from '../schemas/parse';
import { SellerParties } from '../seller-parties';
import {
    parseJson,
    Specifications,
    type Reference,
    type SpecificationApi,
    type Undo
} from '../specification/specifications';
import { TmfProxy } from '../tmf-proxy';
import { FileGuards } from '../../files/file-guards';
import { filePathsIn } from '../../files/file-policy';
import { hasInvalidProfilePicture } from './launch-requirements';
import { orchestrationPlanProblem } from './orchestration-plan';
import { PriceReferences } from './price-references';
import {
    changesLockedCharacteristics,
    removedCharacteristicIds,
    validCharacteristics,
    withContractManagementTarget
} from './product-rules';

type Json = Record<string, unknown>;

// More bundled products than anybody puts together by hand; each one is a request to the API
const MAX_BUNDLED = 50;
// What the list of the ids may carry; any other filter would show what its owner has not published
const idsQuery = z.strictObject({ id: z.string(), ...pagination });
const LIST_FILTERS = new Set(Object.keys(idsQuery.shape));
const PAGE = 100;

const PRODUCT: SpecificationApi = {
    upstream: 'tmforum.catalog',
    collection: 'productSpecification',
    noun: 'Product spec',
    dependents: {
        upstream: 'tmforum.catalog',
        path: '/productOffering',
        field: 'productSpecification.id',
        noun: 'offerings'
    },
    messages: {
        list: 'You are not authorized to list the product specs',
        read: 'Unauthorized to retrieve a product spec that is not launched',
        create: 'You are not authorized to create resources',
        notOwner: 'The user making the request and the specified owner are not the same user',
        update: 'The user making the request is not the owner of the accessed resource',
        missing: 'The required resource does not exist',
        retireInUse: (inUse) =>
            `All the attached offerings must be retired or obsolete to retire a product (blocked by offerings ${inUse.map((offering) => String(offering['id'])).join(', ')})`
    }
};

// The specifications that a product has to wait for before it is launched
const DEPENDENCIES: { field: string; upstream: UpstreamName; collection: string; noun: string }[] = [
    { field: 'serviceSpecification', upstream: 'tmforum.service', collection: 'serviceSpecification', noun: 'service' },
    {
        field: 'resourceSpecification',
        upstream: 'tmforum.resource',
        collection: 'resourceSpecification',
        noun: 'resource'
    }
];

const statusOf = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '');

const idsOf = (references: unknown): string[] =>
    Array.isArray(references)
        ? (references as unknown[]).flatMap((one) =>
              isRecord(one) && typeof one['id'] === 'string' ? [one['id']] : []
          )
        : [];

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');

/**
 * The product specifications a seller owns. What a product is made of is checked before it is stored: its characteristics and, for a
 * bundle, the products in it, which have to be the seller's and not bundles. The charging backend checks a product before it is made
 * and is told after it was made, and the same for a new version of a digital product, which is the only change to its asset; when it
 * cannot be told, or what depends on the product cannot be updated, the client is told what is left. A product is launched once the
 * service and resource specifications that it is made of are, and retired or made obsolete once its offerings are.
 */
@Injectable()
export class ProductSpecifications extends Specifications {
    private readonly log = new Logger(ProductSpecifications.name);

    constructor(
        proxy: TmfProxy,
        owned: OwnedResources,
        config: AppConfigService,
        sellers: SellerParties,
        private readonly charging: ChargingAssets,
        private readonly prices: PriceReferences,
        private readonly files: FileGuards,
        private readonly discarded: DiscardHooks
    ) {
        super(proxy, owned, config, sellers, PRODUCT);
    }

    /** A product that is used by an offering or that is part of a bundle of products is not deleted. */
    protected override async references(req: Request, id: string): Promise<Reference[]> {
        return [
            ...(await super.references(req, id)),
            {
                upstream: 'tmforum.catalog',
                path: '/productSpecification',
                query: `bundledProductSpecification.id=${encodeURIComponent(id)}`,
                noun: 'product spec bundles'
            }
        ];
    }

    /** What only the product needed (its compliance validation, which is another part of the marketplace) goes with it. */
    protected override async afterDiscard(_req: Request, discarded: Json): Promise<void> {
        if (typeof discarded['id'] === 'string') {
            await this.discarded.run('productSpecification', discarded['id']);
        }
    }

    /** The seller's own products; when it is the products with some ids that are asked for, the ones that anybody may read or that are theirs. */
    override async list(req: Request, res: Response): Promise<void> {
        const filters = Object.keys(req.query);
        const ids = req.query['id'];
        if (typeof ids !== 'string' || filters.some((name) => !LIST_FILTERS.has(name))) {
            return super.list(req, res);
        }
        const wanted = ids.split(',');
        if (wanted.length > PAGE || !wanted.every(isResourceId)) {
            throw new DomainError('Invalid query', 400);
        }
        const params = queryParams(req.query, parseRequest(idsQuery, req.query, 'Invalid query'));
        const response = await this.proxy.send(req, {
            upstream: this.api.upstream,
            path: `/${this.api.collection}`,
            method: 'GET',
            search: `?${params.toString()}`
        });
        const found = parseJson(response.body);
        if (response.status >= 400 || !Array.isArray(found)) {
            this.proxy.reply(res, response);
            return;
        }
        const shown = (found as unknown[]).filter((one) => isRecord(one) && this.visibility(req, one) !== 'nobody');
        const counted = response.headers.has('x-total-count') ? { 'x-total-count': String(shown.length) } : {};
        this.proxy.reply(res, { ...response, body: JSON.stringify(shown) }, counted);
    }

    protected override async beforeCreate(req: Request, product: Json): Promise<Undo | undefined> {
        product['validFor'] ??= { startDateTime: new Date().toISOString() };
        await this.assertValid(req, product, null);
        await this.charging.validateProduct(req, product);
        return undefined;
    }

    /** The charging backend is told the product was made; it is only logged when it cannot be, since the catalog has the product. */
    protected override async afterCreate(req: Request, created: Json): Promise<void> {
        await this.charging.postCreateProduct(req, created);
    }

    protected override async beforeUpdate(
        req: Request,
        id: string,
        current: Json,
        changes: Json
    ): Promise<Undo | undefined> {
        if (!current['validFor'] && !changes['validFor']) {
            changes['validFor'] = { startDateTime: new Date().toISOString() };
        }
        const status = statusOf(changes['lifecycleStatus']);
        if (status === 'obsolete' && statusOf(current['lifecycleStatus']) !== 'obsolete') {
            await this.assertOfferingsObsolete(req, id);
        }
        const removed = removedCharacteristicIds(current, changes);
        if (removed.length > 0 && statusOf(current['lifecycleStatus']) !== 'active') {
            throw new DomainError(
                'Product specification characteristics can only be removed from active product specifications',
                422
            );
        }
        if (statusOf(current['lifecycleStatus']) !== 'active' && changesLockedCharacteristics(current, changes)) {
            throw new DomainError(
                'The access policy and the credentials configuration can only be changed in active product specifications',
                422
            );
        }
        if (
            (changes['isBundle'] || changes['bundledProductSpecification']) &&
            statusOf(current['lifecycleStatus']) !== 'active'
        ) {
            throw new DomainError(
                'It is not allowed to update bundle related attributes (isBundle, bundledProductSpecification) in launched products',
                422
            );
        }
        if (statusOf(current['lifecycleStatus']) !== 'launched' && status === 'launched') {
            await this.assertDependenciesLaunched(req, current, changes);
        }
        await this.assertValid(
            req,
            changes,
            Array.isArray(current['productSpecCharacteristic'])
                ? (current['productSpecCharacteristic'] as unknown[])
                : []
        );
        await this.charging.validateProductUpdate(req, this.proposed(current, changes));
        return undefined;
    }

    /** The charging backend is told of the change before what depended on a removed characteristic is updated. */
    protected override async afterUpdate(req: Request, updated: Json): Promise<void> {
        await this.charging.postUpdateProduct(req, updated);
    }

    protected override prepareUpdate(
        current: Json,
        changes: Json
    ): { changes: Json; after?: (req: Request) => Promise<void> } {
        const removed = removedCharacteristicIds(current, changes);
        if (removed.length === 0) {
            return { changes };
        }
        const id = String(current['id']);
        return {
            changes,
            after: async (req) => {
                try {
                    await this.prices.remove(req, id, removed);
                } catch (error) {
                    throw new BadGatewayError(
                        `The product spec ${id} was changed and ${reasonOf(error).replace(/^The /, 'the ')}`
                    );
                }
            }
        };
    }

    // ---- What a product has to be

    /** The characteristics, the picture, the plan and the bundle of what the seller sends; `previous` is what the product has now, nothing when it is made. */
    private async assertValid(req: Request, product: Json, previous: unknown[] | null): Promise<void> {
        // The access policy of a product grants reading the files it names: they have to be the seller's
        await this.files.checkProductSpecFiles(product, req.user?.partyId);
        if (hasInvalidProfilePicture(product)) {
            throw new DomainError('Product profile picture must use a valid image format (SVG, PNG, JPEG or GIF)', 422);
        }
        if (
            product['productSpecCharacteristic'] &&
            !validCharacteristics(product['productSpecCharacteristic'], previous)
        ) {
            throw new DomainError('Invalid product spec characteristics', 422);
        }
        // Last, so that what the seller sent about it is not what is checked nor kept
        withContractManagementTarget(product, filePathsIn(product).length > 0);
        const problem = orchestrationPlanProblem(product['orchestrationPlan']);
        if (problem !== undefined) {
            throw new DomainError(problem, 422);
        }
        if (product['isBundle']) {
            await this.assertBundle(req, product);
        }
    }

    private async assertBundle(req: Request, product: Json): Promise<void> {
        const bundled = product['bundledProductSpecification'];
        if (!Array.isArray(bundled) || bundled.length < 2) {
            throw new DomainError('Product spec bundles must contain at least two bundled product specs', 422);
        }
        if (bundled.length > MAX_BUNDLED) {
            throw new DomainError(`Product spec bundles cannot contain more than ${MAX_BUNDLED} product specs`, 422);
        }
        const partyId = req.user?.partyId ?? '';
        for (const reference of bundled as unknown[]) {
            if (!isRecord(reference) || !reference['href']) {
                throw new DomainError('Missing required field href in bundleProductSpecification', 422);
            }
            const id = reference['id'];
            const unreadable = new DomainError('The attached product cannot be read or does not exist', 422);
            if (typeof id !== 'string' || !isResourceId(id)) {
                throw unreadable;
            }
            const response = await this.proxy.send(req, {
                upstream: this.api.upstream,
                path: this.path(id),
                method: 'GET',
                search: ''
            });
            const found = parseJson(response.body);
            if (response.status >= 400 || !isRecord(found)) {
                throw unreadable;
            }
            if (!isRelatedAs(found, partyId, this.config.auth.roles.seller)) {
                throw new ForbiddenError(
                    `You are not authorized to include the product spec ${id} in a product spec bundle`
                );
            }
            if (found['isBundle']) {
                throw new DomainError(
                    'It is not possible to include a product spec bundle in another product spec bundle',
                    422
                );
            }
            if (found['lifecycleStatus'] && !['active', 'launched'].includes(statusOf(found['lifecycleStatus']))) {
                throw new DomainError('Only Active or Launched product specs can be included in a bundle', 422);
            }
        }
    }

    /** A product is launched only when the service and the resource specifications that it is made of are. */
    private async assertDependenciesLaunched(req: Request, current: Json, changes: Json): Promise<void> {
        for (const dependency of DEPENDENCIES) {
            const ids = [...new Set(idsOf(changes[dependency.field] ?? current[dependency.field]))];
            if (ids.length === 0) {
                continue;
            }
            const failure = new DomainError(`Error getting ${dependency.noun} specification through the API`, 400);
            if (!ids.every(isResourceId)) {
                throw failure;
            }
            const search =
                ids.length === 1
                    ? '?fields=lifecycleStatus'
                    : `?id=${ids.map(encodeURIComponent).join(',')}&fields=lifecycleStatus&limit=${ids.length}`;
            const path =
                ids.length === 1
                    ? `/${dependency.collection}/${encodeURIComponent(ids[0] ?? '')}`
                    : `/${dependency.collection}`;
            const response = await this.proxy.send(req, { upstream: dependency.upstream, path, method: 'GET', search });
            const body = parseJson(response.body);
            const found = Array.isArray(body) ? (body as unknown[]) : isRecord(body) ? [body] : [];
            if (response.status >= 400 || found.length !== ids.length) {
                throw failure;
            }
            if (!found.every((one) => isRecord(one) && statusOf(one['lifecycleStatus']) === 'launched')) {
                throw new DomainError(
                    `It is not allowed to launch a product spec without launching ${dependency.noun} spec previously`,
                    409
                );
            }
        }
    }

    /** A product is made obsolete only when all its offerings are. */
    private async assertOfferingsObsolete(req: Request, id: string): Promise<void> {
        for (let page = 0; page < this.config.limits.readAll.maxPages; page += 1) {
            const search = `?productSpecification.id=${encodeURIComponent(id)}&fields=lifecycleStatus&limit=${PAGE}&offset=${page * PAGE}`;
            const response = await this.proxy.send(req, {
                upstream: 'tmforum.catalog',
                path: '/productOffering',
                method: 'GET',
                search
            });
            const found = parseJson(response.body);
            if (response.status >= 400 || !Array.isArray(found)) {
                throw new BadGatewayError('The offerings of the product spec could not be read');
            }
            const pending = (found as unknown[]).filter(
                (one) => !isRecord(one) || statusOf(one['lifecycleStatus']) !== 'obsolete'
            );
            if (pending.length > 0) {
                throw new DomainError('All the attached offerings must be obsolete to make a product obsolete', 409);
            }
            if (found.length < PAGE) {
                return;
            }
        }
        throw new BadGatewayError('The offerings of the product spec could not be read');
    }
}

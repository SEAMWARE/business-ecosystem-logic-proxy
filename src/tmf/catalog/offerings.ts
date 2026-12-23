import { isDeepStrictEqual } from 'node:util';
import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { pagination, queryParams, sorting } from '../schemas/pagination';
import { parseRequest } from '../schemas/parse';
import { BadGatewayError, DomainError, ForbiddenError, NotFoundError } from '../../common/domain-error';
import { AppConfigService } from '../../config/app-config.service';
import { OperatorService } from '../../operator/operator.service';
import { ChargingAssets } from '../charging-assets';
import { AS_JSON, PRIVATE } from '../http-options';
import { callerParty, isRecord, isRelatedAs } from '../related-party';
import { isResourceId } from '../resource-id.pipe';
import {
    isDraft,
    isRetired,
    isValidStatusTransition,
    sameRelatedParties,
    validateNameAndDescription
} from '../specification/specification-rules';
import { parseJson } from '../specification/specifications';
import type { UpstreamResponse } from '../../http-client/upstream-client';
import { MarketplaceSearch, withTotal } from '../marketplace-search';
import { TmfProxy } from '../tmf-proxy';
import { LaunchRequirements } from './launch-requirements';

const shown = (value: unknown): string => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));
import { OfferingParties } from './offering-parties';
import { hasRole } from '../../auth/access/roles';

type Json = Record<string, unknown>;

// What an offering is made of cannot be changed afterwards
const FIXED_FIELDS = ['isBundle', 'productSpecification', 'bundledProductOffering'];
// More than this many bundled offerings or categories is not an offering that anybody makes by hand
const MAX_BUNDLED = 50;
const MAX_CATEGORIES = 30;

const ID = /^[A-Za-z0-9:._-]{1,200}$/;
const IDS = /^[A-Za-z0-9:._-]{1,200}(,[A-Za-z0-9:._-]{1,200}){0,99}$/;

// What anybody may ask of the list of offerings, with what each filter may be; a category may also be one of the filters of the search engine
const offeringsQuery = z.strictObject({
    ...pagination,
    ...sorting(),
    lifecycleStatus: z
        .string()
        .regex(/^[A-Za-z]{1,20}(,[A-Za-z]{1,20}){0,5}$/)
        .optional(),
    isBundle: z
        .string()
        .regex(/^(true|false)$/)
        .optional(),
    'category.id': z
        .string()
        .regex(/^[^&;#=]{1,500}$/)
        .optional(),
    'name*': z
        .string()
        .regex(/^[^&;#]{1,300}$/)
        .optional(),
    keyword: z
        .string()
        .regex(/^[^&;#]{1,200}$/)
        .optional(),
    'relatedParty.id': z.string().regex(ID).optional(),
    'relatedParty.role': z
        .string()
        .regex(/^[A-Za-z]{1,30}$/)
        .optional(),
    // Whatever the client says about who the offerings are for, the proxy says it itself
    'relatedParty.role*': z
        .string()
        .regex(/^.{1,200}$/)
        .optional(),
    'productOfferingPrice.id': z.string().regex(IDS).optional(),
    'productSpecification.id': z.string().regex(ID).optional(),
    id: z.string().regex(IDS).optional()
});

const statusOf = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '');

const parseObject = (text: string): Json => {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) {
        throw new DomainError('Invalid body', 400);
    }
    return parsed;
};

/**
 * The offerings of the catalog API, as far as the portal uses them: one is read by anybody unless it was made for a buyer, who and
 * the seller are the only ones to see it; a seller makes them for the products they own (or for bundles of their own offerings), in
 * a catalog of theirs when the route says so, and changes and retires them. The charging backend checks an offering before it is
 * made and is told after it was made or changed; when it cannot be told the client is told what is left.
 */
@Injectable()
export class Offerings {
    private readonly logger = new Logger(Offerings.name);

    constructor(
        private readonly proxy: TmfProxy,
        private readonly config: AppConfigService,
        private readonly operator: OperatorService,
        private readonly parties: OfferingParties,
        private readonly charging: ChargingAssets,
        private readonly launch: LaunchRequirements,
        private readonly search: MarketplaceSearch
    ) {}

    private get roles(): { seller: string; customer: string } {
        return this.config.auth.roles;
    }

    private path(id: string): string {
        return `/productOffering/${encodeURIComponent(id)}`;
    }

    // ---- Read

    async read(req: Request, res: Response, id: string): Promise<void> {
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            method: 'GET',
            search: ''
        });
        if (response.status >= 400) {
            this.proxy.reply(res, response);
            return;
        }
        const offering = parseJson(response.body);
        if (!isRecord(offering)) {
            throw new BadGatewayError('The offering could not be read');
        }
        // An offering made for a buyer is not given to anybody else, and nobody is told that it exists
        const forBuyer = this.hasBuyer(offering);
        if (forBuyer && !this.isBuyerOrSeller(req, offering)) {
            throw new NotFoundError('The required resource does not exist');
        }
        this.proxy.reply(res, response, forBuyer ? PRIVATE : {});
    }

    private hasBuyer(offering: Json): boolean {
        const customer = this.roles.customer.toLowerCase();
        return (
            Array.isArray(offering['relatedParty']) &&
            offering['relatedParty'].some((party) => isRecord(party) && statusOf(party['role']) === customer)
        );
    }

    private isBuyerOrSeller(req: Request, offering: Json): boolean {
        const partyId = req.user?.partyId;
        return (
            typeof partyId === 'string' &&
            (isRelatedAs(offering, partyId, this.roles.customer) || isRelatedAs(offering, partyId, this.roles.seller))
        );
    }

    // ---- List

    /**
     * The offerings that the caller may read, as the catalog API pages them. The ones made for a buyer are for the buyer and the
     * seller only: unless the caller asks for the offerings of their own, the query leaves out the ones that name a buyer. A keyword
     * or a category goes to the search engine first, which pages and sorts and gives the ids, when the marketplace has one (a keyword without one is refused). On the
     * route of a catalog, the categories of the catalog are what the offerings have to be in.
     */
    async list(req: Request, res: Response, catalogId?: string): Promise<void> {
        const asked = this.listFilters(req);
        if (asked.has('keyword') && !this.search.enabled) {
            // A list that ignored the keyword would look like its answer
            throw new DomainError('The search is not available', 501);
        }
        const categories = catalogId === undefined ? undefined : await this.categoriesOfCatalog(req, catalogId);
        if (categories?.length === 0) {
            // A catalog with no categories has no offerings; v11 listed all of them
            this.proxy.reply(res, this.emptyList(), PRIVATE);
            return;
        }
        const partyId = req.user?.partyId;
        const own = partyId !== undefined && asked.get('relatedParty.id') === partyId;
        const params = new URLSearchParams();
        let order: string[] | undefined;
        // How many the engine found in all: the catalog API only counts the ids of this page
        let total: number | undefined;
        const keyword = asked.get('keyword');
        if (this.search.enabled && (keyword !== undefined || asked.has('category.id'))) {
            ({ ids: order, total } = await this.search.offerings(req, {
                keyword: asked.get('keyword'),
                categories: asked.get('category.id'),
                sort: asked.get('sort'),
                offset: asked.get('offset'),
                limit: asked.get('limit'),
                organizationId: asked.get('relatedParty.id')
            }));
            if (order.length === 0) {
                this.proxy.reply(res, this.emptyList(total), own ? PRIVATE : {});
                return;
            }
            params.set('id', order.join(','));
            params.set('limit', asked.get('limit') ?? String(order.length));
        } else {
            for (const [name, value] of asked) {
                if (name !== 'relatedParty.role*') {
                    params.set(name, value);
                }
            }
            this.assertCategoryIds(params.get('category.id'));
        }
        if (categories !== undefined) {
            params.set('category', categories.join(','));
        }
        if (!own) {
            params.set('relatedParty.role*', `^(?!${this.roles.customer}$).*$`);
        }
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: '/productOffering',
            method: 'GET',
            search: `?${params.toString()}`
        });
        this.proxy.reply(
            res,
            response.status >= 400 ? response : withTotal(this.listed(req, response, order), total),
            own ? PRIVATE : {}
        );
    }

    /** The page as the API gave it, in the order of the search engine when there was one, and with no offering that the caller may not read. */
    private listed(req: Request, response: UpstreamResponse, order: string[] | undefined): UpstreamResponse {
        const found = parseJson(response.body);
        if (!Array.isArray(found)) {
            throw new BadGatewayError('The offerings could not be read');
        }
        let offerings = (found as unknown[]).filter(isRecord);
        // The query leaves out what is for a buyer, but the roles of the offerings are kept as they were written: this is what the filter cannot see
        const readable = offerings.filter(
            (offering) => !this.hasBuyer(offering) || this.isBuyerOrSeller(req, offering)
        );
        if (readable.length < offerings.length) {
            this.logger.warn(
                { left: offerings.length - readable.length },
                'Offerings for a buyer came in a list of offerings and were left out'
            );
        }
        offerings = readable;
        if (order !== undefined) {
            const place = new Map(order.map((id, index) => [id, index]));
            offerings = offerings.toSorted(
                (a, b) => (place.get(String(a['id'])) ?? 0) - (place.get(String(b['id'])) ?? 0)
            );
        }
        return readable.length === found.length && order === undefined
            ? response
            : { ...response, body: JSON.stringify(offerings) };
    }

    private emptyList(total = 0): UpstreamResponse {
        return {
            status: 200,
            headers: new Headers({ 'content-type': 'application/json', 'x-total-count': String(total) }),
            body: '[]'
        };
    }

    private listFilters(req: Request): Map<string, string> {
        return new Map(queryParams(req.query, parseRequest(offeringsQuery, req.query, 'Invalid query')));
    }
    /** Without a search engine a category is the id of one. */
    private assertCategoryIds(categories: string | null): void {
        if (categories !== null && categories.split(',').some((id) => !isResourceId(id))) {
            throw new DomainError('Invalid query', 400);
        }
    }

    private async categoriesOfCatalog(req: Request, catalogId: string): Promise<string[]> {
        const catalog = await this.getRecord(
            req,
            `/catalog/${encodeURIComponent(catalogId)}`,
            new DomainError('The attached catalog cannot be read or does not exist', 422),
            'The catalog could not be read'
        );
        const categories = Array.isArray(catalog['category']) ? (catalog['category'] as unknown[]) : [];
        return categories.flatMap((category) =>
            isRecord(category) && typeof category['id'] === 'string' && isResourceId(category['id'])
                ? [category['id']]
                : []
        );
    }

    // ---- Create

    async create(req: Request, res: Response, text: string, catalogId?: string): Promise<void> {
        const { id: _id, href: _href, ...offering } = parseObject(text);
        if (!this.isSeller(req)) {
            throw new ForbiddenError('You are not authorized to create resources');
        }
        const partyId = callerParty(req, 'You are not authorized to create resources');
        validateNameAndDescription(offering, 'Product offering', true, this.config.limits);
        this.parties.assertShape(offering['relatedParty']);
        offering['validFor'] ??= { startDateTime: new Date().toISOString() };
        const launching = statusOf(offering['lifecycleStatus']) === 'launched';
        const product = await this.assertComposition(
            req,
            offering,
            partyId,
            ['active', 'launched'],
            'Offerings can only be attached to active or launched products',
            'create'
        );
        const catalogCategory = catalogId === undefined ? undefined : await this.assertCatalog(req, catalogId, partyId);
        // The parties are looked up when they are needed, which is before the offering is checked for a launch and otherwise after the charging backend has checked it
        let parties: Json[] | undefined;
        const partiesOf = async (): Promise<Json[]> =>
            (parties ??= await this.parties.of(req, offering['relatedParty'], partyId));
        if (launching) {
            await this.assertCanLaunch(req, { ...offering, relatedParty: await partiesOf() }, product);
        }
        const categories = await this.categoriesOf(
            req,
            offering['category'],
            partyId,
            catalogCategory === undefined ? [] : [catalogCategory]
        );
        if (categories.length > 0) {
            offering['category'] = categories;
        }
        // The charging backend checks the offering as the client sent it, as v11 did, and the parties and the schema are written after
        await this.charging.validateOffering(req, offering);
        offering['relatedParty'] = await partiesOf();
        offering['@schemaLocation'] = this.config.catalog.offeringSchema;
        const created = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: '/productOffering',
            method: 'POST',
            body: JSON.stringify(offering),
            ...AS_JSON,
            search: ''
        });
        if (created.status >= 400) {
            this.proxy.reply(res, created);
            return;
        }
        const stored = parseJson(created.body);
        if (!isRecord(stored)) {
            throw new BadGatewayError('The offering was created but its answer could not be read');
        }
        await this.charging.postCreateOffering(req, stored);
        this.logger.log({ offeringId: stored['id'] }, 'An offering was created');
        this.proxy.reply(res, created);
    }

    // ---- Update

    async update(req: Request, res: Response, id: string, text: string): Promise<void> {
        const { id: _id, href: _href, ...changes } = parseObject(text);
        const partyId = callerParty(req, 'The user making the request is not the owner of the accessed resource');
        const current = await this.readOne(req, id);
        await this.assertOwner(req, current, partyId);
        if ('relatedParty' in changes && !sameRelatedParties(current['relatedParty'], changes['relatedParty'])) {
            throw new DomainError('The field "relatedParty" can not be modified', 409);
        }
        if (current['validFor'] === undefined && changes['validFor'] === undefined) {
            changes['validFor'] = { startDateTime: new Date().toISOString() };
        }
        const status = changes['lifecycleStatus'];
        if (status !== undefined && status !== null && !isValidStatusTransition(current['lifecycleStatus'], status)) {
            throw new DomainError(
                `Cannot transition from lifecycle status ${shown(current['lifecycleStatus'])} to ${shown(status)}`,
                400
            );
        }
        validateNameAndDescription(changes, 'Product offering', false, this.config.limits);
        for (const field of FIXED_FIELDS) {
            if (changes[field] && !isDeepStrictEqual(changes[field], current[field])) {
                throw new ForbiddenError(`Field ${field} cannot be modified`);
            }
        }
        if (statusOf(status) === 'launched') {
            const product = await this.assertComposition(
                req,
                current,
                partyId,
                ['launched'],
                'Offerings can only be launched when the attached product is also launched',
                'update'
            );
            await this.assertCanLaunch(req, current, product);
        }
        if ('category' in changes) {
            changes['category'] = await this.categoriesOf(
                req,
                changes['category'],
                partyId,
                await this.catalogCategoriesOf(req, current)
            );
        }
        changes['@schemaLocation'] = this.config.catalog.offeringSchema;
        // The charging backend checks what the offering would be once the change is made: what is sent replaces what it has, field by field
        await this.charging.validateOfferingUpdate(req, { ...current, ...changes, id: current['id'] });
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            body: JSON.stringify(changes),
            ...AS_JSON,
            search: ''
        });
        if (response.status < 400) {
            await this.tell(req, response.body, id, 'changed');
        }
        this.proxy.reply(res, response);
    }

    /** A delete retires the offering, which stays in the catalog. */
    async retire(req: Request, res: Response, id: string): Promise<void> {
        const partyId = callerParty(req, 'The user making the request is not the owner of the accessed resource');
        const current = await this.readOne(req, id);
        await this.assertOwner(req, current, partyId);
        if (isDraft(current['lifecycleStatus'])) {
            await this.discard(req, res, id, current, partyId);
            return;
        }
        if (isRetired(current['lifecycleStatus'])) {
            throw new DomainError('The resource is already retired', 409);
        }
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            method: 'PATCH',
            body: JSON.stringify({ lifecycleStatus: 'Retired' }),
            ...AS_JSON,
            search: ''
        });
        if (response.status < 400) {
            await this.tell(req, response.body, id, 'retired');
        }
        this.proxy.reply(res, response);
    }

    /** A draft is taken away for good, unless it is part of a bundle; its prices go with it. */
    private async discard(req: Request, res: Response, id: string, offering: Json, partyId: string): Promise<void> {
        if ((await this.offeringsReferring(req, 'bundledProductOffering.id', id, 1)).length > 0) {
            throw new DomainError(
                'The product offering cannot be deleted because it is included in offering bundles',
                409
            );
        }
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            method: 'DELETE',
            search: ''
        });
        if (response.status < 400) {
            this.logger.log({ offeringId: id }, 'A draft offering was deleted');
            try {
                await this.deletePrices(req, offering, partyId);
            } catch (error) {
                this.logger.warn(
                    { offeringId: id, err: error },
                    'A draft offering was deleted and its prices could not be cleaned up'
                );
            }
        }
        this.proxy.reply(res, response);
    }

    /** The ids of the offerings that name `value` in `field`; a few are enough to know whether there are any. */
    private async offeringsReferring(req: Request, field: string, value: string, limit: number): Promise<string[]> {
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: '/productOffering',
            method: 'GET',
            search: `?${field}=${encodeURIComponent(value)}&fields=id&limit=${limit}`
        });
        const found = parseJson(response.body);
        if (response.status >= 400 || !Array.isArray(found)) {
            throw new BadGatewayError('The offerings that refer to the offering could not be read');
        }
        return found.flatMap((one) => (isRecord(one) && typeof one['id'] === 'string' ? [one['id']] : []));
    }

    private async priceOf(req: Request, id: string): Promise<Json | undefined> {
        if (!isResourceId(id)) {
            return undefined;
        }
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: `/productOfferingPrice/${encodeURIComponent(id)}`,
            method: 'GET',
            search: ''
        });
        const found = parseJson(response.body);
        return response.status < 400 && isRecord(found) ? found : undefined;
    }

    /**
     * The prices of a deleted offering and the components of its price plans. Only what is the caller's goes, and what another offering
     * still names stays: the offering names the ids, and they are not proof that they are its own.
     */
    private async deletePrices(req: Request, offering: Json, partyId: string): Promise<void> {
        const idsOf = (references: unknown): string[] =>
            (Array.isArray(references) ? (references as unknown[]) : []).flatMap((one) =>
                isRecord(one) && typeof one['id'] === 'string' ? [one['id']] : []
            );
        const own = new Map<string, Json>();
        for (const id of idsOf(offering['productOfferingPrice'])) {
            const price = await this.priceOf(req, id);
            if (price !== undefined && isRelatedAs(price, partyId, this.roles.seller)) {
                own.set(id, price);
                for (const componentId of idsOf(price['bundledPopRelationship'])) {
                    const component = own.has(componentId) ? undefined : await this.priceOf(req, componentId);
                    if (component !== undefined && isRelatedAs(component, partyId, this.roles.seller)) {
                        own.set(componentId, component);
                    }
                }
            }
        }
        for (const id of own.keys()) {
            if ((await this.offeringsReferring(req, 'productOfferingPrice.id', id, 1)).length > 0) {
                continue;
            }
            const removed = await this.proxy.send(req, {
                upstream: 'tmforum.catalog',
                path: `/productOfferingPrice/${encodeURIComponent(id)}`,
                method: 'DELETE',
                search: ''
            });
            if (removed.status >= 400) {
                this.logger.warn(
                    { priceId: id, statusCode: removed.status },
                    'The price of a deleted offering could not be deleted'
                );
            }
        }
    }

    /** The charging backend is told what the offering is now; the change was made, so when it cannot be told it is only logged. */
    private async tell(req: Request, body: string, id: string, done: string): Promise<void> {
        const stored = parseJson(body);
        await this.charging.postUpdateOffering(req, isRecord(stored) ? stored : { id });
        this.logger.log({ offeringId: id }, `An offering was ${done}`);
    }

    // ---- What an offering has to be

    private isSeller(req: Request): boolean {
        return hasRole(req.user?.roles, this.roles.seller);
    }

    private async readOne(req: Request, id: string): Promise<Json> {
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            method: 'GET',
            search: ''
        });
        if (response.status === 404) {
            throw new NotFoundError('The required resource does not exist');
        }
        const found = parseJson(response.body);
        if (response.status >= 400 || !isRecord(found)) {
            throw new BadGatewayError('The offering could not be read');
        }
        return found;
    }

    private async getRecord(req: Request, path: string, absent: DomainError, failure: string): Promise<Json> {
        const response = await this.proxy.send(req, { upstream: 'tmforum.catalog', path, method: 'GET', search: '' });
        if (response.status === 404) {
            throw absent;
        }
        const found = parseJson(response.body);
        if (response.status >= 400 || !isRecord(found)) {
            throw new BadGatewayError(failure);
        }
        return found;
    }

    /** The caller owns the offering: they are its seller or, when it names nobody, the seller of its product. */
    private async assertOwner(req: Request, offering: Json, partyId: string): Promise<void> {
        if (!(await this.owns(req, offering, partyId))) {
            throw new ForbiddenError('The user making the request is not the owner of the accessed resource');
        }
    }

    private async owns(req: Request, offering: Json, partyId: string): Promise<boolean> {
        if (Array.isArray(offering['relatedParty']) && offering['relatedParty'].length > 0) {
            return isRelatedAs(offering, partyId, this.roles.seller);
        }
        const productId = isRecord(offering['productSpecification'])
            ? offering['productSpecification']['id']
            : undefined;
        if (typeof productId !== 'string' || !isResourceId(productId)) {
            return false;
        }
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: `/productSpecification/${encodeURIComponent(productId)}`,
            method: 'GET',
            search: ''
        });
        return response.status < 400 && isRelatedAs(parseJson(response.body), partyId, this.roles.seller);
    }

    /**
     * What the offering is made of: a bundle has at least two offerings of the caller and no product, and any other has the product
     * of the caller (which is given back). What it is made of has to be in one of the states.
     */
    private async assertComposition(
        req: Request,
        offering: Json,
        partyId: string,
        states: string[],
        wrongState: string,
        operation: 'create' | 'update'
    ): Promise<Json> {
        if (offering['isBundle']) {
            await this.assertBundle(req, offering, partyId, states, wrongState);
            return {};
        }
        const bundled = offering['bundledProductOffering'];
        if (Array.isArray(bundled) && bundled.length > 0) {
            throw new DomainError(
                'Product offerings which are not a bundle cannot contain a bundled product offering',
                422
            );
        }
        const reference = offering['productSpecification'];
        if (!isRecord(reference) || Object.keys(reference).length === 0) {
            throw new DomainError('Product offerings must contain a productSpecification', 422);
        }
        if (typeof reference['id'] !== 'string' || !isResourceId(reference['id'])) {
            throw new DomainError('The product specification of the offering is not valid', 422);
        }
        const product = await this.getRecord(
            req,
            `/productSpecification/${encodeURIComponent(reference['id'])}`,
            new DomainError(`The product specification ${reference['id']} cannot be accessed or does not exists`, 422),
            'The product specification of the offering could not be read'
        );
        if (!isRelatedAs(product, partyId, this.roles.seller)) {
            throw new ForbiddenError(`You are not allowed to ${operation} offerings for products you do not own`);
        }
        if (!states.includes(statusOf(product['lifecycleStatus']))) {
            throw new DomainError(wrongState, 400);
        }
        return product;
    }

    private async assertBundle(
        req: Request,
        offering: Json,
        partyId: string,
        states: string[],
        wrongState: string
    ): Promise<void> {
        if (offering['productSpecification']) {
            throw new DomainError('Product offering bundles cannot contain a product specification', 422);
        }
        const bundled = offering['bundledProductOffering'];
        if (!Array.isArray(bundled) || bundled.length < 2) {
            throw new DomainError('Product offering bundles must contain at least two bundled offerings', 422);
        }
        if (bundled.length > MAX_BUNDLED) {
            throw new DomainError(`Product offering bundles cannot contain more than ${MAX_BUNDLED} offerings`, 422);
        }
        for (const entry of bundled) {
            if (!isRecord(entry) || typeof entry['href'] !== 'string') {
                throw new DomainError('Missing required field href in bundled offering', 422);
            }
            const id = typeof entry['id'] === 'string' && isResourceId(entry['id']) ? entry['id'] : undefined;
            const missing = new DomainError(
                `The bundled offering ${shown(entry['id'])} cannot be accessed or does not exists`,
                422
            );
            if (id === undefined) {
                throw missing;
            }
            const included = await this.getRecord(
                req,
                this.path(id),
                missing,
                'The bundled offering could not be read'
            );
            if (included['isBundle']) {
                throw new DomainError('Product offering bundles cannot include another bundle', 422);
            }
            if (!(await this.owns(req, included, partyId))) {
                throw new ForbiddenError('You are not allowed to bundle offerings you do not own');
            }
            if (!states.includes(statusOf(included['lifecycleStatus']))) {
                throw new DomainError(wrongState, 400);
            }
        }
    }

    /** The catalog of the route is the caller's and is active or launched; its category is the one that its offerings carry. */
    private async assertCatalog(req: Request, catalogId: string, partyId: string): Promise<Json> {
        const catalog = await this.getRecord(
            req,
            `/catalog/${encodeURIComponent(catalogId)}`,
            new NotFoundError('The required resource does not exist'),
            'The catalog attached to the offering cannot be read'
        );
        if (!isRelatedAs(catalog, partyId, this.roles.seller)) {
            throw new ForbiddenError('You are not allowed to create offerings in a catalog you do not own');
        }
        if (!['active', 'launched'].includes(statusOf(catalog['lifecycleStatus']))) {
            throw new DomainError('Offerings can only be created in a catalog that is active or launched', 400);
        }
        const [first] = Array.isArray(catalog['category']) ? (catalog['category'] as unknown[]) : [];
        return isRecord(first) ? first : {};
    }

    private async assertCanLaunch(req: Request, offering: Json, product: Json): Promise<void> {
        if (!(await this.launch.enabled())) {
            return;
        }
        const problems = await this.launch.problems(req, offering, product);
        if (problems.length > 0) {
            this.logger.log({ offeringId: offering['id'], errors: problems }, 'An offering cannot be launched');
            throw new DomainError('The product offering does not meet the requirements to be launched', 400, problems);
        }
    }

    /**
     * What stops an offering from being launched, which the portal asks for before it offers the launch. Only its seller is told: what
     * an offering lacks (its credential, the state of its seller) is nobody else's to know. When the requirements are off nothing stops it.
     */
    async launchCheck(req: Request, id: string): Promise<{ canBeLaunched: boolean; errors: readonly string[] }> {
        const partyId = callerParty(req, 'The user making the request is not the owner of the accessed resource');
        const offering = await this.readOne(req, id);
        await this.assertOwner(req, offering, partyId);
        if (!(await this.launch.enabled())) {
            return { canBeLaunched: true, errors: [] };
        }
        const errors = await this.launch.problems(req, offering);
        return { canBeLaunched: errors.length === 0, errors };
    }

    // ---- Categories

    /**
     * The categories of an offering, once each, as the category API has them, and the ones that `keep` names too. A category has to
     * exist, and the root category of a catalog is not for the offerings of anybody but the seller of the catalog. The categories
     * of the system and the ones of the marketplace are for everybody: they say what kind of offering it is.
     */
    private async categoriesOf(req: Request, wanted: unknown, partyId: string, keep: Json[]): Promise<Json[]> {
        const list = wanted === undefined || wanted === null ? [] : wanted;
        if (!Array.isArray(list) || list.length > MAX_CATEGORIES) {
            throw new DomainError('Invalid categories', 422);
        }
        const ids = new Set<string>();
        for (const entry of [...(list as unknown[]), ...keep]) {
            if (!isRecord(entry) || typeof entry['id'] !== 'string' || !isResourceId(entry['id'])) {
                throw new DomainError('Invalid category', 422);
            }
            ids.add(entry['id']);
        }
        const categories: Json[] = [];
        for (const id of ids) {
            const category = await this.getRecord(
                req,
                `/category/${encodeURIComponent(id)}`,
                new DomainError(`Invalid category with id: ${id}`, 422),
                'The category of the offering could not be read'
            );
            if (this.isCatalogCategory(category) && !isRelatedAs(category, partyId, this.roles.seller)) {
                throw new ForbiddenError(`You are not allowed to use the category ${id}`);
            }
            categories.push({ id, href: category['href'] ?? id, name: category['name'] });
        }
        return categories;
    }

    /** The root category that a seller's catalog has, which is owned by the seller and not by the marketplace. */
    private isCatalogCategory(category: Json): boolean {
        const operatorId = this.operator.seller()?.['id'];
        const seller = this.roles.seller.toLowerCase();
        return (
            category['isRoot'] === true &&
            Array.isArray(category['relatedParty']) &&
            category['relatedParty'].some(
                (party) => isRecord(party) && statusOf(party['role']) === seller && party['id'] !== operatorId
            )
        );
    }

    /** The categories of catalogs that the offering has now, which a change keeps whatever it says. */
    private async catalogCategoriesOf(req: Request, offering: Json): Promise<Json[]> {
        const current = Array.isArray(offering['category']) ? offering['category'] : [];
        const kept: Json[] = [];
        for (const entry of current.slice(0, MAX_CATEGORIES)) {
            if (!isRecord(entry) || typeof entry['id'] !== 'string' || !isResourceId(entry['id'])) {
                continue;
            }
            const category = await this.getRecord(
                req,
                `/category/${encodeURIComponent(entry['id'])}`,
                new DomainError('Invalid category', 422),
                'The category of the offering could not be read'
            );
            if (this.isCatalogCategory(category)) {
                kept.push(entry);
            }
        }
        return kept;
    }
}

import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { BadGatewayError, DomainError, ForbiddenError, NotFoundError } from '../../common/domain-error';
import { AppConfigService } from '../../config/app-config.service';
import { paginate, TOKEN_HEADER } from '../filtered-pagination';
import { AS_JSON, PRIVATE } from '../http-options';
import { OwnedResources } from '../owned-resources';
import { callerParty, isRecord, isRelatedAs } from '../related-party';
import { pagination, queryParams, sorting } from '../schemas/pagination';
import { parseRequest } from '../schemas/parse';
import { SellerParties } from '../seller-parties';
import {
    parseJson,
    PUBLIC_STATUSES,
    Specifications,
    type SpecificationApi,
    type Undo
} from '../specification/specifications';
import { validateNameAndDescription } from '../specification/specification-rules';
import { TmfProxy } from '../tmf-proxy';
import { CatalogDefaults } from './catalog-defaults';
import { DEFAULT_CATALOG_TYPE, systemEntityViolation } from './category-rules';
import { hasRole } from '../../auth/access/roles';
import { requireUser } from '../../auth/access/current-user';

// What a catalog name cannot have; it goes to the search of the portal and to the queries of the API
const INVALID_NAME = /[<>%'"|]/;

// What anybody may ask of the list of catalogs, with what each filter may be
const catalogsQuery = z.strictObject({
    ...pagination,
    ...sorting(),
    lifecycleStatus: z
        .string()
        .regex(/^[A-Za-z]{1,20}(,[A-Za-z]{1,20}){0,5}$/)
        .optional(),
    'relatedParty.id': z
        .string()
        .regex(/^[A-Za-z0-9:._-]{1,200}$/)
        .optional()
});

const CATALOG: SpecificationApi = {
    upstream: 'tmforum.catalog',
    collection: 'catalog',
    noun: 'Catalog',
    dependents: { upstream: 'tmforum.catalog', path: '/productOffering', field: 'category.id', noun: 'offerings' },
    messages: {
        list: 'You are not authorized to list the catalogs',
        read: 'Unauthorized to read a catalog that is not launched',
        create: 'You are not authorized to create resources',
        notOwner: 'The user making the request and the specified owner are not the same user',
        update: 'The user making the request is not the owner of the accessed resource',
        missing: 'The required resource does not exist',
        retireInUse: (inUse) =>
            `Cannot retire a catalog without retiring all the offerings in it (blocked by offerings ${inUse.map((offering) => String(offering['id'])).join(', ')})`
    }
};

const categoryIds = (catalog: Record<string, unknown>): string[] =>
    (Array.isArray(catalog['category']) ? (catalog['category'] as unknown[]) : []).flatMap((category) =>
        isRecord(category) && typeof category['id'] === 'string' ? [category['id']] : []
    );

/**
 * The catalogs a seller owns. A catalog has a name that no other has and a root category of its own, which is made with it and
 * is what the offerings of the catalog point at, so a catalog cannot be given other categories and is retired only when its
 * offerings are. When the catalog cannot be made the category is retired again.
 */
@Injectable()
export class Catalogs extends Specifications {
    constructor(
        proxy: TmfProxy,
        owned: OwnedResources,
        config: AppConfigService,
        sellers: SellerParties,
        private readonly defaults: CatalogDefaults
    ) {
        super(proxy, owned, config, sellers, CATALOG);
    }

    /**
     * The catalogs as the catalog API pages them, so the page and the total are its own. Anybody lists the ones in a state that anybody
     * reads, those of a seller included; the drafts are for their owner, who asks for them with their own party, and an administrator
     * lists them all.
     */
    override async list(req: Request, res: Response): Promise<void> {
        const asked = parseRequest(catalogsQuery, req.query, 'Invalid query');
        const partyId = req.user?.partyId;
        const unrestricted = hasRole(req.user?.roles, this.config.auth.roles.admin);
        const own = unrestricted || (partyId !== undefined && asked['relatedParty.id'] === partyId);
        const statuses = asked.lifecycleStatus?.split(',').map((status) => status.toLowerCase());
        if (!own && (statuses === undefined || !statuses.every((status) => PUBLIC_STATUSES.includes(status)))) {
            throw new ForbiddenError(CATALOG.messages.list);
        }
        const params = queryParams(req.query, asked);
        // The launched catalogs of nobody in particular are the ones that have an offering to buy
        if (statuses?.length === 1 && statuses[0] === 'launched' && !asked['relatedParty.id']) {
            await this.listWithOfferings(req, res, params);
            return;
        }
        await this.proxy.forward(req, res, {
            upstream: 'tmforum.catalog',
            path: '/catalog',
            search: params.size === 0 ? '' : `?${params.toString()}`,
            responseHeaders: own ? PRIVATE : {}
        });
    }

    /**
     * A page of launched catalogs that have a launched offering that anybody may read. The API cannot say which, so the page is filled
     * by reading it in turns and asking for each catalog, and the token of the answer is where the next page starts; the total is not known.
     */
    private async listWithOfferings(req: Request, res: Response, params: URLSearchParams): Promise<void> {
        const rest = new URLSearchParams(params);
        const limit = Number(rest.get('limit'));
        const offset = Number(rest.get('offset') ?? 0);
        rest.delete('limit');
        rest.delete('offset');
        const sent = req.headers[TOKEN_HEADER];
        const { pageSize, maxPages } = this.config.limits.readAll;
        const page = await paginate({
            limit,
            offset,
            ...(typeof sent === 'string' ? { token: sent } : {}),
            fingerprint: `catalog|${rest.toString()}`,
            maxScanned: pageSize * maxPages,
            fetchPage: async (from, size) => {
                const query = new URLSearchParams(rest);
                query.set('offset', String(from));
                query.set('limit', String(size));
                const response = await this.proxy.send(req, {
                    upstream: 'tmforum.catalog',
                    path: '/catalog',
                    method: 'GET',
                    search: `?${query.toString()}`
                });
                const found = parseJson(response.body);
                if (response.status >= 400 || !Array.isArray(found)) {
                    throw new BadGatewayError('The catalogs could not be read');
                }
                return found;
            },
            predicate: (catalog) => isRecord(catalog) && this.hasOfferings(req, catalog)
        });
        const headers = new Headers({ 'content-type': 'application/json' });
        if (page.token !== undefined) {
            headers.set(TOKEN_HEADER, page.token);
        }
        this.proxy.reply(res, { status: 200, headers, body: JSON.stringify(page.items) }, {});
    }

    private async hasOfferings(req: Request, catalog: Record<string, unknown>): Promise<boolean> {
        const categories = categoryIds(catalog);
        if (categories.length === 0) {
            return false;
        }
        // An offering made for a buyer is not one that anybody may buy
        const search = new URLSearchParams({
            category: categories.join(','),
            lifecycleStatus: 'Launched',
            limit: '1',
            'relatedParty.role*': `^(?!${this.config.auth.roles.customer}$).*$`
        });
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: '/productOffering',
            method: 'GET',
            search: `?${search.toString()}`
        });
        const found = parseJson(response.body);
        if (response.status >= 400 || !Array.isArray(found)) {
            throw new BadGatewayError('The offerings of a catalog could not be read');
        }
        return found.length > 0;
    }

    /**
     * The name and the description of a catalog, changed by an administrator, who needs not be the owner: it is how the default catalog,
     * which has no owner, is edited. What the platform keeps and the names that are reserved are protected as for anybody else.
     */
    async updateAsAdministrator(req: Request, res: Response, id: string, body: string): Promise<void> {
        const changes = JSON.parse(body) as Record<string, unknown>;
        if (
            Object.keys(changes).length === 0 ||
            Object.keys(changes).some((field) => field !== 'name' && field !== 'description')
        ) {
            throw new DomainError('Only the name and the description of a catalog can be changed here', 400);
        }
        const read = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            method: 'GET',
            search: ''
        });
        if (read.status === 404) {
            throw new NotFoundError('The required resource does not exist');
        }
        const current = parseJson(read.body);
        if (read.status >= 400 || !isRecord(current)) {
            throw new BadGatewayError('The catalog could not be read');
        }
        validateNameAndDescription(changes, 'Catalog', false, this.config.limits);
        await this.beforeUpdate(req, id, current, changes);
        await this.proxy.forward(req, res, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            body: JSON.stringify(changes),
            ...AS_JSON,
            search: ''
        });
    }

    /** The default catalog and the system categories are the platform's: nobody else can make a catalog the default one, and a catalog cannot be named as a system category. */
    private assertNotReserved(changes: Record<string, unknown>, previous: Record<string, unknown> | undefined): void {
        const type = changes['catalogType'];
        if (
            typeof type === 'string' &&
            type.toLowerCase() === DEFAULT_CATALOG_TYPE &&
            previous?.['catalogType'] !== DEFAULT_CATALOG_TYPE
        ) {
            throw new ForbiddenError(
                `The catalog type ${DEFAULT_CATALOG_TYPE} is reserved to the default catalog of the platform`
            );
        }
        const name = changes['name'];
        if (
            typeof name === 'string' &&
            this.config.catalog.systemCategories.some(
                (category) => category.name.trim().toLowerCase() === name.trim().toLowerCase()
            )
        ) {
            throw new DomainError('This catalog name is reserved', 409);
        }
    }

    private assertNotPlatform(method: string, id: string, body: unknown): void {
        const violation = systemEntityViolation(this.defaults, 'catalog', method, id, body);
        if (violation !== undefined) {
            throw new ForbiddenError(violation);
        }
    }

    /** What the platform keeps is checked first, so that retiring the default catalog is refused as such and not for the state it is in. */
    override async update(req: Request, res: Response, id: string, body: string): Promise<void> {
        this.assertNotPlatform('PATCH', id, parseJson(body));
        await super.update(req, res, id, body);
    }

    protected override beforeRetire(_req: Request, current: Record<string, unknown>): Promise<Undo | undefined> {
        this.assertNotPlatform('DELETE', String(current['id']), undefined);
        return Promise.resolve(undefined);
    }

    protected override assertDiscardable(_req: Request, current: Record<string, unknown>): Promise<void> {
        this.assertNotPlatform('DELETE', String(current['id']), undefined);
        return Promise.resolve();
    }

    /**
     * The category that was made with the catalog goes with it. Only the root category of the seller is theirs to remove: the
     * categories of the system and of the marketplace, which a catalog may also name, are not.
     */
    protected override async afterDiscard(req: Request, discarded: Record<string, unknown>): Promise<void> {
        const partyId = callerParty(req, this.api.messages.update);
        for (const categoryId of categoryIds(discarded)) {
            const path = `/category/${encodeURIComponent(categoryId)}`;
            const response = await this.proxy.send(req, {
                upstream: 'tmforum.catalog',
                path,
                method: 'GET',
                search: ''
            });
            const category = parseJson(response.body);
            if (
                response.status >= 400 ||
                !isRecord(category) ||
                category['isRoot'] !== true ||
                !isRelatedAs(category, partyId, this.config.auth.roles.seller)
            ) {
                continue;
            }
            const removed = await this.proxy.send(req, {
                upstream: 'tmforum.catalog',
                path,
                method: 'DELETE',
                search: ''
            });
            if (removed.status >= 400) {
                this.logger.warn(
                    { categoryId, statusCode: removed.status },
                    'The category of a deleted catalog could not be deleted'
                );
            }
        }
    }

    protected override async beforeCreate(req: Request, catalog: Record<string, unknown>): Promise<Undo | undefined> {
        this.assertNotReserved(catalog, undefined);
        await this.assertNameFree(req, catalog['name'], undefined);
        catalog['validFor'] ??= { startDateTime: new Date().toISOString() };
        const [seller] = catalog['relatedParty'] as Record<string, unknown>[];
        const category = {
            isRoot: true,
            name: catalog['name'],
            lifecycleStatus: 'Launched',
            relatedParty: this.sellers.of(seller as Record<string, unknown>, requireUser(req))
        };
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: '/category',
            body: JSON.stringify(category),
            ...AS_JSON,
            search: ''
        });
        const created = parseJson(response.body);
        if (response.status >= 400 || !isRecord(created) || typeof created['id'] !== 'string') {
            throw new BadGatewayError('Error creating the associated category');
        }
        catalog['category'] = [{ id: created['id'], href: created['href'], name: created['name'] }];
        return async () => {
            try {
                const retired = await this.proxy.send(req, {
                    upstream: 'tmforum.catalog',
                    path: `/category/${encodeURIComponent(created['id'] as string)}`,
                    method: 'PATCH',
                    body: JSON.stringify({ lifecycleStatus: 'Retired' }),
                    ...AS_JSON,
                    search: ''
                });
                return retired.status < 400
                    ? undefined
                    : `the category ${created['id'] as string} could not be retired`;
            } catch {
                return `the category ${created['id'] as string} could not be retired`;
            }
        };
    }

    protected override async beforeUpdate(
        req: Request,
        id: string,
        current: Record<string, unknown>,
        changes: Record<string, unknown>
    ): Promise<Undo | undefined> {
        this.assertNotPlatform('PATCH', id, changes);
        this.assertNotReserved(changes, current);
        if (
            'category' in changes &&
            categoryIds(changes).toSorted().join() !== categoryIds(current).toSorted().join()
        ) {
            throw new DomainError('The field "category" can not be modified', 409);
        }
        if (typeof changes['name'] === 'string') {
            await this.assertNameFree(req, changes['name'], id);
        }
        return undefined;
    }

    protected override async dependentsFilter(req: Request, id: string): Promise<string | undefined> {
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: this.path(id),
            method: 'GET',
            search: ''
        });
        const catalog = parseJson(response.body);
        if (response.status >= 400 || !isRecord(catalog)) {
            throw new BadGatewayError('The catalog could not be read');
        }
        const ids = categoryIds(catalog);
        return ids.length === 0 ? undefined : `category.id=${ids.map(encodeURIComponent).join(',')}`;
    }

    private async assertNameFree(req: Request, name: unknown, own: string | undefined): Promise<void> {
        if (typeof name !== 'string' || INVALID_NAME.test(name)) {
            throw new DomainError('Invalid format, these characters have been temporarily disabled', 400);
        }
        const response = await this.proxy.send(req, {
            upstream: 'tmforum.catalog',
            path: '/catalog',
            method: 'GET',
            search: `?name=${encodeURIComponent(name)}`
        });
        const same = parseJson(response.body);
        if (response.status >= 400 || !Array.isArray(same)) {
            throw new BadGatewayError('It was impossible to check if there is another catalog with the same name');
        }
        if (same.some((other) => !isRecord(other) || other['id'] !== own)) {
            throw new DomainError('This catalog name is already taken', 409);
        }
    }
}

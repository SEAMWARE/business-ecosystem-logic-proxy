import { Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { BadGatewayError, DomainError, ForbiddenError, NotFoundError } from '../../common/domain-error';
import { AppConfigService } from '../../config/app-config.service';
import type { UpstreamName } from '../../config/upstream-names';
import type { UpstreamResponse } from '../../http-client/upstream-client';
import { AS_JSON, PRIVATE } from '../http-options';
import { OwnedResources } from '../owned-resources';
import { callerParty, isOwnedOnlyBy, isRecord, isRelatedAs } from '../related-party';
import { SellerParties } from '../seller-parties';
import { TmfProxy, type ProxyTarget } from '../tmf-proxy';
import {
    isDraft,
    isInUse,
    isRetired,
    isValidStatusTransition,
    sameRelatedParties,
    validateNameAndDescription
} from './specification-rules';
import { hasRole } from '../../auth/access/roles';
import { requireUser } from '../../auth/access/current-user';

/** What differs between the APIs whose specifications a seller owns: where they are, what still uses them, and what v11 said. */
export interface SpecificationApi {
    upstream: UpstreamName;
    /** The collection of the API, `resourceSpecification`. */
    collection: string;
    /** What it is called in a refusal about its name or description, such as `Resource spec`. */
    noun: string;
    /** Whether it is read only by its owner, whatever its state; what has the deployment of a product in it is. */
    privateReads?: boolean;
    /** What still uses a specification, which has to be retired before it; nothing when it can be retired at once. */
    dependents?: {
        upstream: UpstreamName;
        path: string;
        /** The field that names the specification in what uses it. */
        field: string;
        /** What they are called, such as `product specs`. */
        noun: string;
    };
    messages: {
        list: string;
        read: string;
        create: string;
        /** The refusal when the caller is a seller and the body names somebody else as the owner; `create` by default. */
        notOwner?: string;
        update: string;
        missing: string;
        retireInUse: (inUse: Record<string, unknown>[]) => string;
    };
}

/** Something that refers to a specification: where to look for it and how it names the specification, with what it is called in a refusal. */
export interface Reference {
    upstream: UpstreamName;
    path: string;
    query: string;
    noun: string;
}

/** Takes back what was done before a step that failed; what it returns, when there is something, is what it could not take back. */
export type Undo = () => Promise<string | undefined>;

// What anybody may read; a specification in any other state, a draft, is for its owner
export const PUBLIC_STATUSES = ['launched', 'retired', 'obsolete'];

const shown = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

const parseObject = (body: string): Record<string, unknown> => {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) {
        throw new DomainError('Invalid body', 400);
    }
    return parsed;
};

export const parseJson = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

/**
 * The specifications of an API where a seller owns them: the list is the caller's own, one is read by anybody once it is not a
 * draft, it is created and changed only by a seller who owns it, and a retirement, by a change or a delete, waits until what uses
 * it is retired. An API that does more than keep them extends this and takes the steps it needs; a step that comes after another
 * that made something elsewhere takes it back when it fails.
 */
export class Specifications {
    protected readonly logger = new Logger(Specifications.name);

    constructor(
        protected readonly proxy: TmfProxy,
        private readonly owned: OwnedResources,
        protected readonly config: AppConfigService,
        protected readonly sellers: SellerParties,
        protected readonly api: SpecificationApi
    ) {}

    /** Further checks of what a seller sends, on a create and on a change. */
    protected validate(_specification: Record<string, unknown>): void | Promise<void> {
        // None by default
    }

    /** Before a create is sent: it may change the specification, and give what undoes what it made if the create fails. */
    protected beforeCreate(_req: Request, _specification: Record<string, unknown>): Promise<Undo | undefined> {
        return Promise.resolve(undefined);
    }

    /** Once the specification is made: what has to be told elsewhere. If it throws, what was made stays, and it is for the step to deal with it. */
    protected afterCreate(_req: Request, _created: Record<string, unknown>): Promise<void> {
        return Promise.resolve();
    }

    /** Once what the seller sends is valid and before a change is sent: checks that need to ask elsewhere, and what undoes what they made if the change fails. */
    protected beforeUpdate(
        _req: Request,
        _id: string,
        _current: Record<string, unknown>,
        _changes: Record<string, unknown>
    ): Promise<Undo | undefined> {
        return Promise.resolve(undefined);
    }

    /** Before a change is sent: the changes that go on, and what is done once the change has been made. */
    protected prepareUpdate(
        _current: Record<string, unknown>,
        changes: Record<string, unknown>
    ): { changes: Record<string, unknown>; after?: (req: Request) => Promise<void> } {
        return { changes };
    }

    /** Once a change has been made: what has to be told elsewhere. If it throws, the change stays, and it is for the step to deal with it. */
    protected afterUpdate(_req: Request, _updated: Record<string, unknown>): Promise<void> {
        return Promise.resolve();
    }

    /** What the specification would be once the changes are made: what it has, with what is sent in place of it (a list is replaced whole), and its own id. */
    protected proposed(current: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
        return { ...current, ...changes, id: current['id'] };
    }

    /** Before a specification is retired: it may give what undoes what it made if the retirement fails. */
    protected beforeRetire(_req: Request, _current: Record<string, unknown>): Promise<Undo | undefined> {
        return Promise.resolve(undefined);
    }

    protected path(id: string): string {
        return `/${this.api.collection}/${encodeURIComponent(id)}`;
    }

    private unreadable(): BadGatewayError {
        return new BadGatewayError(`The ${this.api.noun.toLowerCase()} could not be read`);
    }

    protected isSeller(req: Request): boolean {
        return hasRole(req.user?.roles, this.config.auth.roles.seller);
    }

    list(req: Request, res: Response): Promise<void> {
        return this.owned.list(req, res, {
            upstream: this.api.upstream,
            path: `/${this.api.collection}`,
            role: 'seller',
            refusal: this.api.messages.list
        });
    }

    async read(req: Request, res: Response, id: string): Promise<void> {
        const response = await this.proxy.send(req, { upstream: this.api.upstream, path: this.path(id), search: '' });
        const forEverybody = response.status >= 400 || this.assertReadable(req, response.body);
        this.proxy.reply(res, response, forEverybody ? {} : PRIVATE);
    }

    async create(req: Request, res: Response, body: string): Promise<void> {
        const { id: _id, href: _href, ...specification } = parseObject(body);
        if (!this.isSeller(req)) {
            throw new ForbiddenError(this.api.messages.create);
        }
        if (!isOwnedOnlyBy(specification, callerParty(req, this.api.messages.create), this.config.auth.roles.seller)) {
            throw new ForbiddenError(this.api.messages.notOwner ?? this.api.messages.create);
        }
        validateNameAndDescription(specification, this.api.noun, true, this.config.limits);
        await this.validate(specification);
        const undo = await this.beforeCreate(req, specification);
        const [seller] = specification['relatedParty'] as Record<string, unknown>[];
        specification['relatedParty'] = this.sellers.of(seller as Record<string, unknown>, requireUser(req));
        const response = await this.sendOrUndo(
            req,
            {
                upstream: this.api.upstream,
                path: `/${this.api.collection}`,
                body: JSON.stringify(specification),
                ...AS_JSON
            },
            undo,
            `The ${this.api.noun.toLowerCase()} could not be created`
        );
        if (response.status < 400) {
            const created = parseJson(response.body);
            if (isRecord(created)) {
                await this.afterCreate(req, created);
            }
        }
        this.proxy.reply(res, response);
    }

    async update(req: Request, res: Response, id: string, body: string): Promise<void> {
        const changes = parseObject(body);
        const current = await this.owner(req, id);
        if ('relatedParty' in changes && !sameRelatedParties(current['relatedParty'], changes['relatedParty'])) {
            throw new DomainError('The field "relatedParty" can not be modified', 409);
        }
        const status = changes['lifecycleStatus'];
        if (status !== undefined && status !== null) {
            if (!isValidStatusTransition(current['lifecycleStatus'], status)) {
                throw new DomainError(
                    `Cannot transition from lifecycle status ${shown(current['lifecycleStatus'])} to ${shown(status)}`,
                    400
                );
            }
            if (!isRetired(current['lifecycleStatus']) && isRetired(status)) {
                await this.assertNotInUse(req, id);
            }
        }
        validateNameAndDescription(changes, this.api.noun, false, this.config.limits);
        await this.validate(changes);
        const undo = await this.beforeUpdate(req, id, current, changes);
        const { changes: sent, after } = this.prepareUpdate(current, changes);
        const response = await this.sendOrUndo(
            req,
            { upstream: this.api.upstream, path: this.path(id), body: JSON.stringify(sent), ...AS_JSON },
            undo,
            `The ${this.api.noun.toLowerCase()} could not be updated`
        );
        if (response.status < 400) {
            const updated = parseJson(response.body);
            await this.afterUpdate(req, isRecord(updated) ? updated : { ...this.proposed(current, sent), id });
            await after?.(req);
        }
        this.proxy.reply(res, response);
    }

    /**
     * A delete takes a draft away for good, and only when nothing refers to it; anything else, which was launched at some time, is retired
     * and stays in the catalog.
     */
    async retire(req: Request, res: Response, id: string): Promise<void> {
        const current = await this.owner(req, id);
        if (this.discardsDrafts && isDraft(current['lifecycleStatus'])) {
            await this.discard(req, res, id, current);
            return;
        }
        if (!isInUse(current)) {
            throw new DomainError('The resource is already retired', 409);
        }
        await this.assertNotInUse(req, id);
        const undo = await this.beforeRetire(req, current);
        const response = await this.sendOrUndo(
            req,
            {
                upstream: this.api.upstream,
                path: this.path(id),
                method: 'PATCH',
                body: JSON.stringify({ lifecycleStatus: 'Retired' }),
                ...AS_JSON
            },
            undo,
            `The ${this.api.noun.toLowerCase()} could not be retired`
        );
        this.proxy.reply(res, response);
    }

    /** Whether a draft is deleted for good; a specification that has more than itself to take away says that it is not and is retired instead. */
    protected readonly discardsDrafts: boolean = true;

    /** What refers to the specification, and so keeps it from being deleted: by default what names it in `dependents.field`. */
    protected async references(req: Request, id: string): Promise<Reference[]> {
        const { dependents } = this.api;
        const filter = dependents === undefined ? undefined : await this.dependentsFilter(req, id);
        return dependents === undefined || filter === undefined
            ? []
            : [{ upstream: dependents.upstream, path: dependents.path, query: filter, noun: dependents.noun }];
    }

    /** A specification that cannot be deleted whatever it is in; it says why by throwing. */
    protected assertDiscardable(_req: Request, _current: Record<string, unknown>): Promise<void> {
        return Promise.resolve();
    }

    /** Once a draft is deleted, what only it needed goes too. The delete was made, so a failure here is only logged. */
    protected afterDiscard(_req: Request, _discarded: Record<string, unknown>): Promise<void> {
        return Promise.resolve();
    }

    private async discard(req: Request, res: Response, id: string, current: Record<string, unknown>): Promise<void> {
        await this.assertDiscardable(req, current);
        await this.assertUnreferenced(req, id);
        const response = await this.proxy.send(req, {
            upstream: this.api.upstream,
            path: this.path(id),
            method: 'DELETE',
            search: ''
        });
        if (response.status < 400) {
            this.logger.log({ collection: this.api.collection, id }, 'A draft was deleted');
            try {
                await this.afterDiscard(req, current);
            } catch (error) {
                this.logger.warn(
                    { collection: this.api.collection, id, err: error },
                    'A draft was deleted and what it left could not be cleaned up'
                );
            }
        }
        this.proxy.reply(res, response);
    }

    /** Nothing refers to the specification, not even what is retired: a reference to what is gone would be left pointing at nothing. */
    private async assertUnreferenced(req: Request, id: string): Promise<void> {
        for (const reference of await this.references(req, id)) {
            const response = await this.proxy.send(req, {
                upstream: reference.upstream,
                path: reference.path,
                method: 'GET',
                search: `?${reference.query}&fields=id&limit=1`
            });
            const found = parseJson(response.body);
            if (response.status >= 400 || !Array.isArray(found)) {
                throw new BadGatewayError(
                    `The ${reference.noun} of the ${this.api.noun.toLowerCase()} could not be read`
                );
            }
            if (found.length > 0) {
                throw new DomainError(
                    `The ${this.api.noun.toLowerCase()} cannot be deleted because it is used by ${reference.noun}`,
                    409
                );
            }
        }
    }

    /** Sends a step, and when it fails takes back what the steps before it made; if that cannot be done the client is told what is left. */
    private async sendOrUndo(
        req: Request,
        target: ProxyTarget,
        undo: Undo | undefined,
        failure: string
    ): Promise<UpstreamResponse> {
        let response: UpstreamResponse;
        try {
            response = await this.proxy.send(req, target);
        } catch (error) {
            await this.undone(undo, failure);
            throw error;
        }
        if (response.status >= 400) {
            await this.undone(undo, failure);
        }
        return response;
    }

    private async undone(undo: Undo | undefined, failure: string): Promise<void> {
        if (undo === undefined) {
            return;
        }
        const left = await undo();
        this.logger.warn(
            { failure, takenBack: left === undefined, ...(left === undefined ? {} : { left }) },
            'A specification failed and what had been made before is left as said'
        );
        if (left !== undefined) {
            throw new BadGatewayError(`${failure} and ${left}`);
        }
    }

    /** Who may read a specification: everybody, only its owner, or nobody who asks. */
    protected visibility(req: Request, specification: Record<string, unknown>): 'everybody' | 'owner' | 'nobody' {
        const status = specification['lifecycleStatus'];
        const partyId = req.user?.partyId;
        if (
            this.api.privateReads !== true &&
            typeof status === 'string' &&
            PUBLIC_STATUSES.includes(status.toLowerCase())
        ) {
            return 'everybody';
        }
        return typeof partyId === 'string' && isRelatedAs(specification, partyId, this.config.auth.roles.seller)
            ? 'owner'
            : 'nobody';
    }

    private assertReadable(req: Request, body: string): boolean {
        const specification = parseJson(body);
        if (!isRecord(specification)) {
            throw this.unreadable();
        }
        const visibility = this.visibility(req, specification);
        if (visibility === 'nobody') {
            throw new ForbiddenError(this.api.messages.read);
        }
        return visibility === 'everybody';
    }

    /** The specification as the API has it, for a seller who owns it. */
    protected async owner(req: Request, id: string): Promise<Record<string, unknown>> {
        const partyId = callerParty(req, this.api.messages.update);
        if (!this.isSeller(req)) {
            throw new ForbiddenError(this.api.messages.update);
        }
        const response = await this.proxy.send(req, {
            upstream: this.api.upstream,
            path: this.path(id),
            method: 'GET',
            search: ''
        });
        if (response.status === 404) {
            throw new NotFoundError(this.api.messages.missing);
        }
        const current = parseJson(response.body);
        if (response.status >= 400 || !isRecord(current)) {
            throw this.unreadable();
        }
        if (!isRelatedAs(current, partyId, this.config.auth.roles.seller)) {
            throw new ForbiddenError(this.api.messages.update);
        }
        return current;
    }

    /** The filter that finds what uses the specification, or nothing when nothing can; by default what names it in `field`. */
    protected dependentsFilter(_req: Request, id: string): Promise<string | undefined> {
        return Promise.resolve(`${this.api.dependents?.field ?? ''}=${encodeURIComponent(id)}`);
    }

    protected async assertNotInUse(req: Request, id: string): Promise<void> {
        const { dependents } = this.api;
        if (dependents === undefined) {
            return;
        }
        const filter = await this.dependentsFilter(req, id);
        if (filter === undefined) {
            return;
        }
        const { pageSize, maxPages } = this.config.limits.readAll;
        for (let page = 0; page < maxPages; page += 1) {
            const search = `?${filter}&fields=lifecycleStatus&limit=${pageSize}&offset=${page * pageSize}`;
            const response = await this.proxy.send(req, {
                upstream: dependents.upstream,
                path: dependents.path,
                method: 'GET',
                search
            });
            const found = parseJson(response.body);
            if (response.status >= 400 || !Array.isArray(found)) {
                throw new BadGatewayError(
                    `The ${dependents.noun} of the ${this.api.noun.toLowerCase()} could not be read`
                );
            }
            const inUse = (found as unknown[]).filter(isInUse) as Record<string, unknown>[];
            if (inUse.length > 0) {
                throw new DomainError(this.api.messages.retireInUse(inUse), 409);
            }
            if (found.length < pageSize) {
                return;
            }
        }
        throw new BadGatewayError(`The ${dependents.noun} of the ${this.api.noun.toLowerCase()} could not be read`);
    }
}

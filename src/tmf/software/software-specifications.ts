import { Logger } from '@nestjs/common';
import type { Request } from 'express';
import { BadGatewayError } from '../../common/domain-error';
import { AppConfigService } from '../../config/app-config.service';
import { CatalogDefaults } from '../catalog/catalog-defaults';
import { AS_JSON } from '../http-options';
import { OwnedResources } from '../owned-resources';
import { SellerParties } from '../seller-parties';
import { TmfProxy } from '../tmf-proxy';
import { isRecord } from '../related-party';
import { parseJson, Specifications, type SpecificationApi, type Undo } from '../specification/specifications';
import { DeploymentSchemas } from './deployment-schemas';
import {
    reconcileSupportCharacteristics,
    SUPPORT_SPECIFICATION,
    SUPPORT_SPECIFICATION_NAME,
    SUPPORT_SPECIFICATION_TYPE,
    validateDeploymentDefinition
} from './software-rules';
import { requireUser } from '../../auth/access/current-user';

const AVAILABLE = { resourceStatus: 'available', usageState: 'active' };
const SUSPENDED = { resourceStatus: 'suspended', usageState: 'idle' };

const supportPackageOf = (specification: Record<string, unknown>): string | undefined => {
    const reference = specification['softwareSupportPackage'];
    return isRecord(reference) && typeof reference['id'] === 'string' ? reference['id'] : undefined;
};

/**
 * The specifications of the software API. A software specification has a support package, a resource that holds its deployment
 * characteristics and that is made with it, changed with it and suspended with it. The steps that come after one that made something
 * take it back when they fail, and when they cannot the client is told what is left.
 */
export class SoftwareSpecifications extends Specifications {
    private readonly log = new Logger(SoftwareSpecifications.name);
    private supportSpecification: Promise<string> | undefined;

    /** `defaults` knows the support package spec that the start-up found; without it, or until it does, the spec is looked for. */
    constructor(
        proxy: TmfProxy,
        owned: OwnedResources,
        config: AppConfigService,
        sellers: SellerParties,
        api: SpecificationApi,
        private readonly schemas: DeploymentSchemas,
        private readonly defaults?: CatalogDefaults
    ) {
        super(proxy, owned, config, sellers, api);
    }

    protected override async validate(specification: Record<string, unknown>): Promise<void> {
        const deployment = validateDeploymentDefinition(specification);
        if (deployment !== undefined) {
            await this.schemas.check(deployment);
        }
    }

    protected override async beforeCreate(
        req: Request,
        specification: Record<string, unknown>
    ): Promise<Undo | undefined> {
        if (specification['@type'] !== 'SoftwareSpecification') {
            return undefined;
        }
        const [seller] = specification['relatedParty'] as Record<string, unknown>[];
        const [owner] = this.sellers.of(seller as Record<string, unknown>, requireUser(req));
        const supportPackage = (supportSpecificationId: string): Record<string, unknown> => ({
            name: `Software Support Package for ${String(specification['name'])}`,
            '@type': 'SoftwareSupportPackage',
            '@baseType': 'Resource',
            ...AVAILABLE,
            resourceSpecification: { id: supportSpecificationId },
            resourceCharacteristic: specification['resourceCharacteristic'] ?? [],
            relatedParty: [owner]
        });
        const failure = 'It was impossible to create the software support package';
        // A spec that was found just now is not asked for again: only one that was known before can have been removed since
        const wasKnown = (this.defaults?.supportPackageSpecId ?? '') !== '';
        let created: Record<string, unknown>;
        try {
            created = await this.call(
                req,
                'POST',
                '/resource',
                supportPackage(await this.supportSpecificationId(req)),
                failure
            );
        } catch (error) {
            // The spec that the start-up found was removed afterwards: it is forgotten, and found or made again, once
            if (!wasKnown || !(await this.forgetSupportSpecificationIfGone(req))) {
                throw error;
            }
            created = await this.call(
                req,
                'POST',
                '/resource',
                supportPackage(await this.supportSpecificationId(req)),
                failure
            );
        }
        const packageId = created['id'];
        if (typeof packageId !== 'string') {
            throw new BadGatewayError('It was impossible to create the software support package');
        }
        delete specification['resourceCharacteristic'];
        specification['softwareSupportPackage'] = { id: packageId };
        return async () => {
            try {
                await this.call(req, 'DELETE', `/resource/${encodeURIComponent(packageId)}`, undefined, '');
                return undefined;
            } catch {
                return `the support package ${packageId} that was made for it could not be removed`;
            }
        };
    }

    protected override prepareUpdate(
        current: Record<string, unknown>,
        changes: Record<string, unknown>
    ): { changes: Record<string, unknown>; after?: (req: Request) => Promise<void> } {
        const packageId = supportPackageOf(current);
        if (
            current['@type'] !== 'SoftwareSpecification' ||
            !changes['resourceCharacteristic'] ||
            packageId === undefined
        ) {
            return { changes };
        }
        const { resourceCharacteristic, ...rest } = changes;
        return {
            changes: rest,
            after: async (req) => {
                await this.call(
                    req,
                    'PATCH',
                    `/resource/${encodeURIComponent(packageId)}`,
                    { resourceCharacteristic },
                    'The software specification was updated but its characteristics could not be saved in the support package'
                );
            }
        };
    }

    // A draft that is deleted takes its support package with it; the delete was made, so a package that stays is logged by the caller
    protected override async afterDiscard(req: Request, discarded: Record<string, unknown>): Promise<void> {
        const packageId = supportPackageOf(discarded);
        if (packageId !== undefined) {
            await this.call(
                req,
                'DELETE',
                `/resource/${encodeURIComponent(packageId)}`,
                undefined,
                'The support package of a deleted software specification could not be deleted'
            );
        }
    }

    protected override async beforeRetire(req: Request, current: Record<string, unknown>): Promise<Undo | undefined> {
        const packageId = supportPackageOf(current);
        if (packageId === undefined) {
            return undefined;
        }
        const path = `/resource/${encodeURIComponent(packageId)}`;
        await this.call(
            req,
            'PATCH',
            path,
            SUSPENDED,
            'It was impossible to retire the linked software support package'
        );
        return async () => {
            try {
                await this.call(req, 'PATCH', path, AVAILABLE, '');
                return undefined;
            } catch {
                return `the support package ${packageId} could not be made available again`;
            }
        };
    }

    /** The global specification of the support packages, found by its name, or created. Two creates at once make one. */
    private supportSpecificationId(req: Request): Promise<string> {
        const known = this.defaults?.supportPackageSpecId ?? '';
        if (known !== '') {
            return Promise.resolve(known);
        }
        this.supportSpecification ??= this.findOrCreateSupportSpecification(req).finally(() => {
            this.supportSpecification = undefined;
        });
        return this.supportSpecification;
    }

    private async findOrCreateSupportSpecification(req: Request): Promise<string> {
        const search = `?${new URLSearchParams({ '@type': SUPPORT_SPECIFICATION_TYPE, name: SUPPORT_SPECIFICATION_NAME, limit: '100' }).toString()}`;
        const response = await this.proxy.send(req, {
            upstream: this.api.upstream,
            path: '/resourceSpecification',
            method: 'GET',
            search
        });
        if (response.status >= 400) {
            throw new BadGatewayError('It was impossible to check if the software support package spec already exists');
        }
        const found = parseJson(response.body);
        const existing = Array.isArray(found)
            ? (found as unknown[]).find(
                  (item) =>
                      isRecord(item) &&
                      item['name'] === SUPPORT_SPECIFICATION_NAME &&
                      item['@type'] === SUPPORT_SPECIFICATION_TYPE &&
                      typeof item['id'] === 'string'
              )
            : undefined;
        if (isRecord(existing)) {
            if (await this.bringUpToDate(req, existing)) {
                this.defaults?.setSupportPackageSpecId(existing['id'] as string);
            }
            return existing['id'] as string;
        }
        const created = await this.call(
            req,
            'POST',
            '/resourceSpecification',
            SUPPORT_SPECIFICATION,
            'It was impossible to create the software support package spec'
        );
        if (typeof created['id'] !== 'string') {
            throw new BadGatewayError('It was impossible to create the software support package spec');
        }
        this.defaults?.setSupportPackageSpecId(created['id']);
        return created['id'];
    }

    /**
     * Gives a support package spec that was made before the current characteristics the ones it lacks. The packages refer to the spec by its
     * id, so when the API does not take the change they can still be made: it is logged, and since the spec is not remembered it is tried
     * again the next time it is looked for. Says whether the spec has all of them.
     */
    private async bringUpToDate(req: Request, existing: Record<string, unknown>): Promise<boolean> {
        const id = existing['id'] as string;
        const merged = reconcileSupportCharacteristics(existing['resourceSpecCharacteristic']);
        if (merged === undefined) {
            return true;
        }
        try {
            await this.call(
                req,
                'PATCH',
                `/resourceSpecification/${encodeURIComponent(id)}`,
                { resourceSpecCharacteristic: merged },
                'The support package spec could not be updated'
            );
            this.log.debug(`The characteristics of the support package spec ${id} were brought up to date`);
            return true;
        } catch (error) {
            this.log.warn(
                { err: error, specId: id },
                'The support package spec could not be brought up to date: it is used as it is'
            );
            return false;
        }
    }

    /** Forgets the support package spec that is known when it is not in the API any more; says whether it did. */
    private async forgetSupportSpecificationIfGone(req: Request): Promise<boolean> {
        const known = this.defaults?.supportPackageSpecId ?? '';
        if (known === '') {
            return false;
        }
        const response = await this.proxy.send(req, {
            upstream: this.api.upstream,
            path: `/resourceSpecification/${encodeURIComponent(known)}`,
            method: 'GET',
            search: ''
        });
        if (response.status !== 404) {
            return false;
        }
        this.defaults?.setSupportPackageSpecId('');
        return true;
    }

    /** A request of the proxy itself to the API, as the caller; it fails with what could not be done when the API does not answer well. */
    private async call(
        req: Request,
        method: string,
        path: string,
        body: unknown,
        failure: string
    ): Promise<Record<string, unknown>> {
        const response = await this.proxy.send(req, {
            upstream: this.api.upstream,
            path,
            method,
            search: '',
            ...(body === undefined ? {} : { body: JSON.stringify(body), ...AS_JSON })
        });
        if (response.status >= 400) {
            throw new BadGatewayError(failure);
        }
        const answer = parseJson(response.body);
        return isRecord(answer) ? answer : {};
    }
}

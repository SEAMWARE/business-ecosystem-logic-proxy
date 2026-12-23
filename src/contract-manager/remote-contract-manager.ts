import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { BadGatewayError, DomainError } from '../common/domain-error';
import { isResourceId } from '../tmf/resource-id.pipe';
import { isRecord } from '../tmf/related-party';
import { parseJson } from '../tmf/specification/specifications';
import { TmfProxy } from '../tmf/tmf-proxy';
import type { RemoteContractManager } from './contract-manager.client';

const INCOMPLETE =
    'The contract management of your organisation is incomplete: it needs an address, a client id and at least one scope';

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/**
 * The contract management of another participant that the organisation of the caller has set in its profile (the `contractManagement`
 * characteristic of the organisation), which is how an organisation works with the templates of a central marketplace. It is read here, from
 * TMForum, and never taken from the request: whoever makes it is the one who chooses where the contract manager sends it.
 */
@Injectable()
export class RemoteContractManagerResolver {
    private readonly logger = new Logger(RemoteContractManagerResolver.name);

    constructor(private readonly proxy: TmfProxy) {}

    /** The remote of the caller's organisation, or undefined when there is none (also for a caller that is not an organisation). */
    async of(req: Request): Promise<RemoteContractManager | undefined> {
        const partyId = req.user?.partyId;
        if (typeof partyId !== 'string' || !isResourceId(partyId)) {
            return undefined;
        }
        const path = `/organization/${encodeURIComponent(partyId)}`;
        const response = await this.proxy.send(req, { upstream: 'tmforum.party', path, method: 'GET', search: '' });
        if (response.status === 404) {
            return undefined;
        }
        const organization = parseJson(response.body);
        // Going on without it would do at this marketplace what the organisation asked to do at the other one
        if (response.status >= 400 || !isRecord(organization)) {
            this.logger.warn({ path, statusCode: response.status }, 'The organisation could not be read');
            throw new BadGatewayError('The organisation of the caller could not be read');
        }
        return this.remoteOf(organization);
    }

    private remoteOf(organization: Record<string, unknown>): RemoteContractManager | undefined {
        const characteristics = Array.isArray(organization['partyCharacteristic'])
            ? (organization['partyCharacteristic'] as unknown[])
            : [];
        const found = characteristics.find(
            (one) =>
                isRecord(one) && typeof one['name'] === 'string' && one['name'].toLowerCase() === 'contractmanagement'
        );
        const value = isRecord(found) && isRecord(found['value']) ? found['value'] : {};
        const address = text(value['address']);
        const clientId = text(value['clientId']);
        const scope = (Array.isArray(value['scope']) ? (value['scope'] as unknown[]) : [])
            .map(text)
            .filter((one) => one !== '');
        if (address === '' && clientId === '' && scope.length === 0) {
            return undefined;
        }
        if (address === '' || clientId === '' || scope.length === 0) {
            throw new DomainError(INCOMPLETE, 400);
        }
        if (!this.isHttps(address)) {
            throw new DomainError('The contract management of your organisation has to be an https address', 400);
        }
        return { address, clientId, scope: [...new Set(scope)] };
    }

    private isHttps(address: string): boolean {
        try {
            return new URL(address).protocol === 'https:';
        } catch {
            return false;
        }
    }
}

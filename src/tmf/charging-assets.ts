import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { BadGatewayError, DomainError } from '../common/domain-error';
import type { UpstreamResponse } from '../http-client/upstream-client';
import { AS_JSON } from './http-options';
import { isRecord } from './related-party';
import { parseJson } from './specification/specifications';
import { TmfProxy } from './tmf-proxy';

const FAILED = {
    product: 'The server has failed validating the product specification',
    service: 'The server has failed validating the service specification',
    resource: 'The server has failed validating the resource specification',
    offering: 'The server has failed validating the offering'
};

// What the charging backend says about the request itself, which the client is told as it is
const CLIENT_ERRORS = [400, 403, 409, 422];

const PRODUCTS = '/charging/api/assetManagement/assets/validateJob';
const SERVICES = '/charging/api/assetManagement/assets/validateServiceJob';
const RESOURCES = '/charging/api/assetManagement/assets/validateResourceJob';
const OFFERINGS = '/charging/api/assetManagement/assets/offeringJob';
const NOTIFY_COMPLIANCE = '/charging/api/orderManagement/notify/compliance';

/**
 * What the charging backend is told about the products, the services, the resources and the offerings of the catalog. Before a
 * write it checks what is going to be written (`create`, or `update` with what the result would be), and the write does not go on
 * if it refuses. After a write that went through it is told (`post-create`, `post-update`) so that it keeps what it needs, and a
 * failure of that is only logged: it is not for the client, since the catalog already has the change. The routes and the `action` of
 * each call are the backend's, and are known only here.
 */
const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

@Injectable()
export class ChargingAssets {
    private readonly logger = new Logger(ChargingAssets.name);

    constructor(private readonly proxy: TmfProxy) {}

    /** The product is valid, before it is made. */
    validateProduct(req: Request, product: unknown): Promise<void> {
        return this.call(req, PRODUCTS, { action: 'create', product }, FAILED.product);
    }

    /** The product, as it would be left, is valid, before it is changed. */
    validateProductUpdate(req: Request, product: unknown): Promise<void> {
        return this.call(req, PRODUCTS, { action: 'update', product }, FAILED.product);
    }

    postCreateProduct(req: Request, product: unknown): Promise<void> {
        return this.told(req, PRODUCTS, { action: 'post-create', product });
    }

    postUpdateProduct(req: Request, product: unknown): Promise<void> {
        return this.told(req, PRODUCTS, { action: 'post-update', product });
    }

    /** The service specification is valid, before it is made (`create`) or changed (`update`, with what it would be). */
    validateService(req: Request, action: 'create' | 'update', service: unknown): Promise<void> {
        return this.call(req, SERVICES, { action, service }, FAILED.service);
    }

    postWriteService(req: Request, action: 'post-create' | 'post-update', service: unknown): Promise<void> {
        return this.told(req, SERVICES, { action, service });
    }

    /** The resource specification is valid, before it is made (`create`) or changed (`update`, with what it would be). */
    validateResource(req: Request, action: 'create' | 'update', resource: unknown): Promise<void> {
        return this.call(req, RESOURCES, { action, resource }, FAILED.resource);
    }

    postWriteResource(req: Request, action: 'post-create' | 'post-update', resource: unknown): Promise<void> {
        return this.told(req, RESOURCES, { action, resource });
    }

    /** The offering is valid, before it is made. */
    validateOffering(req: Request, offering: unknown): Promise<void> {
        return this.call(req, OFFERINGS, { action: 'create', offering }, FAILED.offering);
    }

    /** The offering, as it would be left, is valid, before it is changed. */
    validateOfferingUpdate(req: Request, offering: unknown): Promise<void> {
        return this.call(req, OFFERINGS, { action: 'update', offering }, FAILED.offering);
    }

    postCreateOffering(req: Request, offering: unknown): Promise<void> {
        return this.told(req, OFFERINGS, { action: 'post-create', offering });
    }

    postUpdateOffering(req: Request, offering: unknown): Promise<void> {
        return this.told(req, OFFERINGS, { action: 'post-update', offering });
    }

    /**
     * Tells the charging backend that the validation of a product was requested; it writes and sends the emails to the compliance team and to the
     * seller. It is only a notice: a failure is logged and goes no further.
     */
    async notifyComplianceValidation(req: Request, organizationId: string, product: unknown): Promise<void> {
        const named = isRecord(product) ? product : {};
        const reference = { id: textOf(named['id']), name: textOf(named['name']) };
        try {
            const response = await this.proxy.send(req, {
                upstream: 'charging',
                path: NOTIFY_COMPLIANCE,
                method: 'POST',
                body: JSON.stringify({ recipient: organizationId, product: reference }),
                ...AS_JSON,
                search: ''
            });
            if (response.status >= 400) {
                this.logger.warn(
                    { organizationId, statusCode: response.status },
                    'The charging backend refused to send a notification'
                );
            }
        } catch (error) {
            this.logger.warn(
                { organizationId, err: error },
                'The charging backend could not be asked to send a notification'
            );
        }
    }

    /** Tells what was already written: the backend failing is logged, and goes no further. */
    private async told(
        req: Request,
        path: string,
        payload: { action: string } & Record<string, unknown>
    ): Promise<void> {
        try {
            await this.call(req, path, payload, 'The charging backend could not be told');
        } catch (error) {
            const { action, ...rest } = payload;
            const [kind] = Object.keys(rest);
            const subject = kind === undefined ? undefined : rest[kind];
            this.logger.warn(
                {
                    action,
                    kind,
                    assetId: isRecord(subject) && typeof subject['id'] === 'string' ? subject['id'] : 'unknown',
                    reason: error instanceof Error ? error.message : 'unknown error'
                },
                'The charging backend was not told of a write that went through'
            );
        }
    }

    /** `payload` is `{ action, <kind> }` with the kind being product, service, resource or offering; only the action, the kind and the id are written to the log. */
    private async call(
        req: Request,
        path: string,
        payload: { action: string } & Record<string, unknown>,
        failure: string
    ): Promise<void> {
        const { action, ...rest } = payload;
        const [kind] = Object.keys(rest);
        const subject = kind === undefined ? undefined : rest[kind];
        const id = isRecord(subject) && typeof subject['id'] === 'string' ? subject['id'] : 'not made yet';
        let response: UpstreamResponse;
        try {
            response = await this.proxy.send(req, {
                upstream: 'charging',
                path,
                method: 'POST',
                body: JSON.stringify(payload),
                ...AS_JSON,
                search: ''
            });
        } catch (error) {
            this.logger.warn({ action, kind, assetId: id, err: error }, 'The charging backend could not be reached');
            throw error;
        }
        if (response.status < 400) {
            return;
        }
        this.logger.warn(
            { action, kind, assetId: id, statusCode: response.status },
            'The charging backend refused the request'
        );
        const said = parseJson(response.body);
        if (CLIENT_ERRORS.includes(response.status)) {
            throw new DomainError(
                isRecord(said) && typeof said['error'] === 'string' ? said['error'] : failure,
                response.status
            );
        }
        throw new BadGatewayError(failure);
    }
}

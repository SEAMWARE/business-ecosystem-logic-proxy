import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { BadGatewayError, DomainError } from '../common/domain-error';
import { AppConfigService } from '../config/app-config.service';
import { outboundFetch } from '../http-client/outbound-fetch';

/**
 * The contract management of another participant, as the contract manager of this marketplace is told to reach it: with it, the operation is
 * not done at the PAP of this one but at the PAP of that one (the contract manager sends it there).
 */
export interface RemoteContractManager {
    address: string;
    clientId: string;
    scope: string[];
}

/** A template of ODRL policy as the contract manager has it: no owner, no scope. */
export const cmTemplate = z.looseObject({
    id: z.string(),
    name: z.string(),
    description: z.string().optional(),
    odrl: z.record(z.string(), z.unknown()),
    naturalLanguage: z.string().optional(),
    placeholders: z.array(z.looseObject({ key: z.string(), name: z.string(), type: z.string() }))
});
export type CmTemplate = z.infer<typeof cmTemplate>;

/** What is sent to make or replace a template. */
export interface CmTemplateBody {
    name: string;
    description?: string | undefined;
    odrl: Record<string, unknown>;
    naturalLanguage?: string | undefined;
    placeholders: Record<string, unknown>[];
}

/** What the PAP evaluates a policy against: an HTTP request or a JSON payload (one of them), as its `/validate` takes it. */
export interface CmValidation {
    policy: Record<string, unknown>;
    testRequest?: Record<string, unknown> | undefined;
    jsonInput?: Record<string, unknown> | undefined;
    additionalContexts?: Record<string, unknown>[] | undefined;
}

/** A policy that is not allowed is a normal answer, with its explanation. */
export const cmValidationResult = z.looseObject({
    allow: z.boolean().optional(),
    explanation: z.array(z.string()).optional()
});
export type CmValidationResult = z.infer<typeof cmValidationResult>;

/** What a policy can use at the PAP (the actions, operators, operands…), as the PAP says it: the editor reads it as it is. */
export const cmMappings = z.looseObject({});
export type CmMappings = z.infer<typeof cmMappings>;

interface Call {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number>;
    body?: Record<string, unknown>;
    remote?: RemoteContractManager | undefined;
}

// What the contract manager can tell a client that is its fault; anything else is its own (or its PAP's), and the client is told it is a 502
const CLIENT_STATUSES = [400, 404];

/** Where the contract manager has what it does at its PAP: the templates, the mappings and the validation. */
const PAP = '/pap';

const encode = (segment: string): string => encodeURIComponent(segment);

/**
 * The contract manager, which keeps the templates of ODRL policy at its PAP. What it answers is told to the client only when it is the
 * client's fault. When a remote contract management is given the contract manager sends the same operation there: the page of
 * the list, or the template, is the remote's.
 */
@Injectable()
export class ContractManagerClient {
    private readonly logger = new Logger(ContractManagerClient.name);

    constructor(private readonly config: AppConfigService) {}

    async listTemplates(page: number, pageSize: number, remote?: RemoteContractManager): Promise<CmTemplate[]> {
        const answer = await this.call({ method: 'GET', path: `${PAP}/template`, query: { page, pageSize }, remote });
        return this.parse(z.array(cmTemplate), answer);
    }

    async getTemplate(id: string, remote?: RemoteContractManager): Promise<CmTemplate> {
        return this.parse(
            cmTemplate,
            await this.call({ method: 'GET', path: `${PAP}/template/${encode(id)}`, remote })
        );
    }

    async createTemplate(template: CmTemplateBody, remote?: RemoteContractManager): Promise<CmTemplate> {
        return this.parse(
            cmTemplate,
            await this.call({ method: 'POST', path: `${PAP}/template`, body: { template }, remote })
        );
    }

    async replaceTemplate(id: string, template: CmTemplateBody, remote?: RemoteContractManager): Promise<CmTemplate> {
        return this.parse(
            cmTemplate,
            await this.call({ method: 'PUT', path: `${PAP}/template/${encode(id)}`, body: { template }, remote })
        );
    }

    async removeTemplate(id: string, remote?: RemoteContractManager): Promise<void> {
        await this.call({ method: 'DELETE', path: `${PAP}/template/${encode(id)}`, remote });
    }

    /** What a policy can use at the PAP, which is the remote contract management's when it is given. */
    async getMappings(remote?: RemoteContractManager): Promise<CmMappings> {
        return this.parse(cmMappings, await this.call({ method: 'GET', path: `${PAP}/mappings`, remote }), 'mappings');
    }

    /** Evaluates the policy at the PAP (the remote's, when it is given); nothing is stored. The policy and its input are not logged. */
    async validate(validation: CmValidation, remote?: RemoteContractManager): Promise<CmValidationResult> {
        return this.parse(
            cmValidationResult,
            await this.call({ method: 'POST', path: `${PAP}/validate`, body: { validation }, remote }),
            'validation'
        );
    }

    private parse<T>(schema: z.ZodType<T>, answer: unknown, what = 'template'): T {
        const parsed = schema.safeParse(answer);
        if (!parsed.success) {
            this.logger.error(`The contract manager answered something that is not a ${what}`);
            throw new BadGatewayError('The contract manager answered something that cannot be understood');
        }
        return parsed.data;
    }

    /**
     * Reads ask for the remote in the query and writes in the body, as the contract manager has it. Without a remote the operation is done at the
     * contract manager's own PAP.
     */
    private async call({ method, path, query, body, remote }: Call): Promise<unknown> {
        const { url, timeoutMs } = this.config.policyTemplates;
        if (url === undefined) {
            throw new DomainError('The policy templates are not available', 503);
        }
        const search = new URLSearchParams();
        for (const [name, value] of Object.entries(query ?? {})) {
            search.set(name, String(value));
        }
        let payload = body;
        if (remote !== undefined) {
            if (method === 'GET') {
                search.set('cmAddress', remote.address);
                search.set('cmClientId', remote.clientId);
                remote.scope.forEach((scope) => search.append('cmScope', scope));
            } else {
                payload = { ...(body ?? {}), contractManagement: remote };
            }
        }
        const target = `${url.replace(/\/+$/, '')}${path}${search.size > 0 ? `?${search.toString()}` : ''}`;
        let response: Response;
        try {
            response = await outboundFetch('contract-manager', target, {
                method,
                headers: {
                    accept: 'application/json',
                    ...(payload === undefined ? {} : { 'content-type': 'application/json' })
                },
                signal: AbortSignal.timeout(timeoutMs),
                ...(payload === undefined ? {} : { body: JSON.stringify(payload) })
            });
        } catch {
            this.logger.error({ method, path }, 'The contract manager could not be reached');
            throw new BadGatewayError('The contract manager is not reachable');
        }
        if (response.status < 400) {
            return response.status === 204 ? undefined : await response.json().catch(() => undefined);
        }
        const message = await this.messageOf(response);
        if (CLIENT_STATUSES.includes(response.status)) {
            throw new DomainError(message ?? `The contract manager answered ${response.status}`, response.status);
        }
        this.logger.error(
            { method, path, statusCode: response.status, ...(message === undefined ? {} : { upstreamError: message }) },
            'The contract manager failed'
        );
        if (response.status === 501) {
            throw new DomainError('The policy templates are not available at the contract manager', 503);
        }
        throw new BadGatewayError(`The contract manager answered ${response.status}`);
    }

    private async messageOf(response: Response): Promise<string | undefined> {
        try {
            const body = (await response.json()) as { message?: unknown };
            return typeof body.message === 'string' && body.message !== '' ? body.message : undefined;
        } catch {
            return undefined;
        }
    }
}

import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { DomainError } from '../common/domain-error';
import { ContractManagerClient, type RemoteContractManager } from '../contract-manager/contract-manager.client';
import { RemoteContractManagerResolver } from '../contract-manager/remote-contract-manager';
import { Page } from '../persistence/page';
import {
    bodyOf,
    viewOf,
    type PolicyTemplateForm,
    type PolicyTemplateListQuery,
    type PolicyTemplateView
} from './policy-template-form';

/** Who makes the request: the request itself, to know the organisation they act for, and whether they are an administrator. */
export interface PolicyCaller {
    req: Request;
    admin: boolean;
}

/**
 * The templates of ODRL policy, which the contract manager keeps at its PAP (or the remote contract management's, when the organisation of
 * the caller has one). The proxy keeps nothing: it decides who may do what, and tells the contract manager where to do it.
 */
@Injectable()
export class PolicyTemplateService {
    private readonly logger = new Logger(PolicyTemplateService.name);

    constructor(
        private readonly contractManager: ContractManagerClient,
        private readonly remotes: RemoteContractManagerResolver
    ) {}

    /**
     * One page. The contract manager pages by page number and does not say how many there are, so `offset` has to start a page, and the
     * total is what is known: the pages up to the next one, which is looked at when this one is full.
     */
    async list(caller: PolicyCaller, query: PolicyTemplateListQuery): Promise<Page<PolicyTemplateView>> {
        if (query.offset % query.limit !== 0) {
            throw new DomainError('offset has to be a multiple of limit', 400);
        }
        const remote = await this.remoteOf(caller, query.local);
        const page = query.offset / query.limit;
        const found = await this.contractManager.listTemplates(page, query.limit, remote);
        const next =
            found.length === query.limit ? await this.contractManager.listTemplates(page + 1, query.limit, remote) : [];
        return new Page(
            found.map((one) => viewOf(one, caller.admin)),
            query.offset + found.length + next.length
        );
    }

    async get(caller: PolicyCaller, id: string, local = false): Promise<PolicyTemplateView> {
        return viewOf(await this.contractManager.getTemplate(id, await this.remoteOf(caller, local)), caller.admin);
    }

    /** The remote contract management of the caller's organisation, unless it is asked for what this contract manager has. */
    private remoteOf(caller: PolicyCaller, local: boolean): Promise<RemoteContractManager | undefined> {
        return local ? Promise.resolve(undefined) : this.remotes.of(caller.req);
    }

    async create(caller: PolicyCaller, form: PolicyTemplateForm): Promise<PolicyTemplateView> {
        const remote = await this.remotes.of(caller.req);
        const made = await this.contractManager.createTemplate(bodyOf(form), remote);
        this.logger.log(`Policy template ${made.id} was created ${this.where(remote)}`);
        return viewOf(made, caller.admin);
    }

    async replace(caller: PolicyCaller, id: string, form: PolicyTemplateForm): Promise<PolicyTemplateView> {
        const remote = await this.remotes.of(caller.req);
        const changed = await this.contractManager.replaceTemplate(id, bodyOf(form), remote);
        this.logger.log(`Policy template ${id} was replaced ${this.where(remote)}`);
        return viewOf(changed, caller.admin);
    }

    async remove(caller: PolicyCaller, id: string): Promise<void> {
        const remote = await this.remotes.of(caller.req);
        await this.contractManager.removeTemplate(id, remote);
        this.logger.log(`Policy template ${id} was removed ${this.where(remote)}`);
    }

    private where(remote: RemoteContractManager | undefined): string {
        return remote === undefined
            ? 'at the contract manager'
            : `at the remote contract management ${new URL(remote.address).host}`;
    }
}

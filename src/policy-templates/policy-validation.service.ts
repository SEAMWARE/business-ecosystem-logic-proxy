import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import {
    ContractManagerClient,
    type CmMappings,
    type CmValidationResult
} from '../contract-manager/contract-manager.client';
import { RemoteContractManagerResolver } from '../contract-manager/remote-contract-manager';
import { validationOf, type policyValidationForm } from './policy-validation-form';
import type { z } from 'zod';

/**
 * What the policy editor asks besides the templates: the mappings a policy can use and whether a policy works against an input. Both are
 * done at the PAP of the contract manager, or at the remote contract management's when the organisation of the caller has one.
 */
@Injectable()
export class PolicyValidationService {
    private readonly logger = new Logger(PolicyValidationService.name);

    constructor(
        private readonly contractManager: ContractManagerClient,
        private readonly remotes: RemoteContractManagerResolver
    ) {}

    /** With `local` it is this contract manager's PAP that is asked, whatever remote the organisation has. */
    async mappings(req: Request, local = false): Promise<CmMappings> {
        return this.contractManager.getMappings(local ? undefined : await this.remotes.of(req));
    }

    /** The policy and the input are not logged: the input may carry a token. */
    async validate(
        req: Request,
        form: z.infer<typeof policyValidationForm>,
        local = false
    ): Promise<CmValidationResult> {
        const result = await this.contractManager.validate(
            validationOf(form),
            local ? undefined : await this.remotes.of(req)
        );
        this.logger.debug(`A policy was validated: allow=${String(result.allow)}`);
        return result;
    }
}

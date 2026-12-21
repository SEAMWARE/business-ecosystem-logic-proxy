import { Injectable, type OnModuleInit } from '@nestjs/common';
import { DiscardHooks } from '../tmf/discard-hooks';
import { ComplianceValidations } from './compliance-validations';

/** A product specification that is deleted does not need its validation in progress any more, so it is closed. */
@Injectable()
export class ComplianceCleanup implements OnModuleInit {
    constructor(
        private readonly hooks: DiscardHooks,
        private readonly validations: ComplianceValidations
    ) {}

    onModuleInit(): void {
        this.hooks.on('productSpecification', async (id) => {
            await this.validations.release(id);
        });
    }
}

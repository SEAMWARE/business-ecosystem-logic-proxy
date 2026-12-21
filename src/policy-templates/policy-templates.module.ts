import { Module } from '@nestjs/common';
import { ContractManagerModule } from '../contract-manager/contract-manager.module';
import { PolicyTemplateController } from './policy-template.controller';
import { PolicyTemplateService } from './policy-template.service';
import { PolicyValidationService } from './policy-validation.service';

/** The templates of ODRL policy, the predefined policies, and what the policy editor asks besides them (mappings, validation): `/policyTemplates`, while the feature is on. The contract manager keeps them. */
@Module({
    imports: [ContractManagerModule],
    controllers: [PolicyTemplateController],
    providers: [PolicyTemplateService, PolicyValidationService]
})
export class PolicyTemplatesModule {}

import { Module } from '@nestjs/common';
import { ContractManagerModule } from '../contract-manager/contract-manager.module';
import { PolicyTemplateController } from './policy-template.controller';
import { PolicyTemplateService } from './policy-template.service';

/** The templates of ODRL policy, the predefined policies: `/policyTemplates`, while the feature is on. They are kept by the contract manager. */
@Module({
    imports: [ContractManagerModule],
    controllers: [PolicyTemplateController],
    providers: [PolicyTemplateService]
})
export class PolicyTemplatesModule {}

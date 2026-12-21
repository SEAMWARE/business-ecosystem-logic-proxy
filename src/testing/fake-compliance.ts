import { Module } from '@nestjs/common';
import { CertificateController } from '../compliance/certificate.controller';
import { CertificateService } from '../compliance/certificate.service';
import { ComplianceCleanup } from '../compliance/compliance-cleanup';
import { ComplianceController } from '../compliance/compliance.controller';
import { ComplianceService } from '../compliance/compliance.service';
import { ComplianceValidationRepository } from '../compliance/compliance-validation.repository';
import type { ComplianceValidation } from '../compliance/compliance-validation.schema';
import { ComplianceValidations } from '../compliance/compliance-validations';
import { TmfModule } from '../tmf/tmf.module';
import { InMemoryRepository } from './in-memory.repository';

/** The validations in progress that a test has kept. */
export const keptValidations = new InMemoryRepository<ComplianceValidation>();

/** The compliance routes as `ComplianceModule` has them, with no database. */
@Module({
    imports: [TmfModule],
    controllers: [ComplianceController, CertificateController],
    providers: [
        ComplianceService,
        CertificateService,
        ComplianceValidations,
        ComplianceCleanup,
        { provide: ComplianceValidationRepository, useValue: keptValidations }
    ]
})
export class FakeComplianceModule {}

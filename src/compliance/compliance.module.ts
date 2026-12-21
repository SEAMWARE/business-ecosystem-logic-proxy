import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { TmfModule } from '../tmf/tmf.module';
import { CertificateController } from './certificate.controller';
import { CertificateService } from './certificate.service';
import { ComplianceCleanup } from './compliance-cleanup';
import { ComplianceController } from './compliance.controller';
import { ComplianceService } from './compliance.service';
import { ComplianceValidationRepository } from './compliance-validation.repository';
import { ComplianceValidation, ComplianceValidationSchema } from './compliance-validation.schema';
import { ComplianceValidations } from './compliance-validations';

/** The compliance certificate that a seller asks for, the record of the validations in progress, and the credential that a certifier uploads for a product. */
@Module({
    imports: [
        TmfModule,
        MongooseModule.forFeature([{ name: ComplianceValidation.name, schema: ComplianceValidationSchema }])
    ],
    controllers: [ComplianceController, CertificateController],
    providers: [
        ComplianceService,
        CertificateService,
        ComplianceValidations,
        ComplianceValidationRepository,
        ComplianceCleanup
    ],
    exports: [ComplianceValidations]
})
export class ComplianceModule {}

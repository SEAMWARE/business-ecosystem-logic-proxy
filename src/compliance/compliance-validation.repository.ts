import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { MongooseRepository } from '../persistence/mongoose.repository';
import { ComplianceValidation } from './compliance-validation.schema';

@Injectable()
export class ComplianceValidationRepository extends MongooseRepository<ComplianceValidation> {
    constructor(@InjectModel(ComplianceValidation.name) model: Model<ComplianceValidation>) {
        super(model);
    }
}

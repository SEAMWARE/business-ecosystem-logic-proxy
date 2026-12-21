import { Injectable } from '@nestjs/common';
import { DomainError } from '../common/domain-error';
import { ComplianceValidationRepository } from './compliance-validation.repository';

const isDuplicate = (error: unknown): boolean =>
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000;

/**
 * The compliance validations that are in progress, one per product specification. The record is what stops a second request while the
 * first is being done by hand, and what the seller reads to know that it is.
 */
@Injectable()
export class ComplianceValidations {
    constructor(private readonly records: ComplianceValidationRepository) {}

    /** Marks the specification as being validated. The database refuses a second record for it, so two requests at once cannot both succeed. */
    async lock(specId: string, partyId: string): Promise<void> {
        try {
            await this.records.create({ specId, partyId, requestedAt: new Date() });
        } catch (error) {
            if (isDuplicate(error)) {
                throw new DomainError('Product specification validation already in progress', 409);
            }
            throw error;
        }
    }

    /** Takes the record away; whether there was one. */
    async release(specId: string): Promise<boolean> {
        return (await this.records.deleteMany({ specId })) > 0;
    }

    /** When the party asked for the validation of the specification, or nothing when it did not: what others asked for is not told. */
    async requestedBy(specId: string, partyId: string): Promise<Date | undefined> {
        return (await this.records.findOne({ specId, partyId }))?.requestedAt;
    }
}

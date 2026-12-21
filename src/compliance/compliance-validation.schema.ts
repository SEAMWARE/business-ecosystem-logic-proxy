import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';

// The collection and the fields are the ones of v11, so that what was kept stays and v11 can still read it. A record has no expiry: the
// validation is done by hand and can take days, and one that is stuck has to stay so that its seller asks for help. It goes when the
// certificate is uploaded, when what it was for is deleted, or when an administrator cancels it
@Schema({ collection: 'compliancevalidations', versionKey: false })
export class ComplianceValidation {
    @Prop({ type: String, required: true, unique: true })
    specId!: string;

    @Prop({ type: String, required: true })
    partyId!: string;

    @Prop({ type: Date, default: Date.now })
    requestedAt!: Date;
}

export const ComplianceValidationSchema = SchemaFactory.createForClass(ComplianceValidation);

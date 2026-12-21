import { X509Certificate } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { AppConfigService } from '../../config/app-config.service';
import { FeatureFlagService } from '../../features/feature-flag.service';
import { isRecord, partiesInRole } from '../related-party';
import { isResourceId } from '../resource-id.pipe';
import { parseJson } from '../specification/specifications';
import { TmfProxy } from '../tmf-proxy';

type Json = Record<string, unknown>;

/** What an offering can fail to meet to be launched; the client is told these codes, which are never text of the caller's. */
export const LAUNCH_ERROR = {
    unsupportedBundle: 'unsupportedBundle',
    missingProductSpecificationId: 'missingProductSpecificationId',
    productSpecificationUnavailable: 'productSpecificationUnavailable',
    missingProfilePicture: 'missingProfilePicture',
    missingSellerOrganization: 'missingSellerOrganization',
    sellerOrganizationUnavailable: 'sellerOrganizationUnavailable',
    missingOrganizationCountry: 'missingOrganizationCountry',
    organizationInitialized: 'organizationInitialized',
    missingComplianceCredential: 'missingComplianceCredential',
    multipleComplianceCredentials: 'multipleComplianceCredentials',
    invalidCredentialFormat: 'invalidCredentialFormat',
    missingCertificate: 'missingCertificate',
    invalidCertificate: 'invalidCertificate',
    missingSignature: 'missingSignature',
    invalidSignature: 'invalidSignature',
    unsupportedSignatureAlgorithm: 'unsupportedSignatureAlgorithm',
    tokenNotYetValid: 'tokenNotYetValid',
    tokenExpired: 'tokenExpired',
    missingCredentialSubject: 'missingCredentialSubject',
    missingIssuer: 'missingIssuer',
    issuerMismatch: 'issuerMismatch',
    missingCertificateOrganizationId: 'missingCertificateOrganizationId',
    missingCredentialType: 'missingCredentialType',
    unsupportedCredentialType: 'unsupportedCredentialType',
    missingCredentialProductId: 'missingCredentialProductId',
    productMismatch: 'productMismatch',
    missingLabelLevel: 'missingLabelLevel',
    unsupportedLabelLevel: 'unsupportedLabelLevel',
    untrustedCertificate: 'untrustedCertificate'
} as const;

export type LaunchError = (typeof LAUNCH_ERROR)[keyof typeof LAUNCH_ERROR];

const LABELS = ['BL', 'P', 'PP'];
const CREDENTIAL_TYPES = new Set(['gx:labelcredential', 'gx.labelcredential.w3c.2']);
const ISSUER_PREFIX = 'did:elsi:';
const IMAGE_TYPES = new Set(['image/svg+xml', 'image/png', 'image/jpeg', 'image/gif']);

const hasText = (value: unknown): boolean => (typeof value === 'string' ? value.trim() !== '' : value != null);
const lower = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Whether a product specification has a profile picture of a type that can be shown. */
export const hasProfilePicture = (product: Json): boolean =>
    Array.isArray(product['attachment']) &&
    product['attachment'].some(
        (attachment) =>
            isRecord(attachment) &&
            lower(attachment['name']) === 'profile picture' &&
            IMAGE_TYPES.has(lower(attachment['attachmentType'])) &&
            typeof attachment['url'] === 'string' &&
            attachment['url'].trim() !== ''
    );

/** A profile picture that is not an image that can be shown, which a product specification cannot have. */
export const hasInvalidProfilePicture = (product: Json): boolean =>
    Array.isArray(product['attachment']) &&
    product['attachment'].some(
        (attachment) =>
            isRecord(attachment) &&
            lower(attachment['name']) === 'profile picture' &&
            !IMAGE_TYPES.has(lower(attachment['attachmentType']))
    );

const organizationIdentifier = (certificate: X509Certificate): string | undefined => {
    const subject = (certificate.toLegacyObject() as { subject?: Record<string, unknown> }).subject;
    const raw = subject?.['organizationIdentifier'] ?? subject?.['2.5.4.97'] ?? subject?.['OID.2.5.4.97'];
    const values = Array.isArray(raw) ? raw : [raw];
    return values.length === 1 && typeof values[0] === 'string' && values[0].trim() !== ''
        ? values[0].trim()
        : undefined;
};

const issuerOf = (payload: JwtPayload, credential: Json): string | undefined => {
    for (const issuer of [payload['iss'], credential['issuer']]) {
        if (typeof issuer === 'string' && issuer.trim() !== '') {
            return issuer.trim();
        }
        if (isRecord(issuer) && typeof issuer['id'] === 'string' && issuer['id'].trim() !== '') {
            return issuer['id'].trim();
        }
    }
    return undefined;
};

interface Certificate {
    pem: string;
    /** Whose it is, by the `organizationIdentifier` of its subject. */
    holder: string | undefined;
}

/** The certificate that comes first in the chain of the credential, or why it is not one. */
const certificateOf = (chain: unknown, errors: LaunchError[]): Certificate | undefined => {
    const first: unknown = Array.isArray(chain) ? chain[0] : undefined;
    if (chain == null || (Array.isArray(chain) && !hasText(first))) {
        errors.push(LAUNCH_ERROR.missingCertificate);
        return undefined;
    }
    if (typeof first !== 'string') {
        errors.push(LAUNCH_ERROR.invalidCertificate);
        return undefined;
    }
    const pem = `-----BEGIN CERTIFICATE-----\n${
        first
            .replaceAll(/\s/g, '')
            .match(/.{1,64}/g)
            ?.join('\n') ?? ''
    }\n-----END CERTIFICATE-----`;
    try {
        return { pem, holder: organizationIdentifier(new X509Certificate(pem)) };
    } catch {
        errors.push(LAUNCH_ERROR.invalidCertificate);
        return undefined;
    }
};

/** What is wrong with what the credential says, once its signature has been checked. Each check is independent, so that the seller is told everything at once. */
const claimProblems = (payload: JwtPayload, productId: unknown, holder: string | undefined): LaunchError[] => {
    const errors: LaunchError[] = [];
    const now = Math.floor(Date.now() / 1000);
    const { nbf, exp } = payload as { nbf?: unknown, exp?: unknown };
    if ([nbf, exp].some((date) => date !== undefined && !isNumber(date))) {
        errors.push(LAUNCH_ERROR.invalidCredentialFormat);
    }
    if (isNumber(nbf) && nbf > now) {
        errors.push(LAUNCH_ERROR.tokenNotYetValid);
    }
    if (isNumber(exp) && exp <= now) {
        errors.push(LAUNCH_ERROR.tokenExpired);
    }

    const nested: unknown = payload['verifiableCredential'] ?? payload['vc'] ?? payload;
    const credential: Json = isRecord(nested) ? nested : {};
    const issuer = issuerOf(payload, credential);
    if (issuer === undefined) {
        errors.push(LAUNCH_ERROR.missingIssuer);
    } else if (holder !== undefined && issuer !== `${ISSUER_PREFIX}${holder}`) {
        errors.push(LAUNCH_ERROR.issuerMismatch);
    }

    const types: unknown[] = Array.isArray(credential['type']) ? credential['type'] : [credential['type']];
    if (types.every((type) => !hasText(type))) {
        errors.push(LAUNCH_ERROR.missingCredentialType);
    } else if (!types.some((type) => CREDENTIAL_TYPES.has(lower(type)))) {
        errors.push(LAUNCH_ERROR.unsupportedCredentialType);
    }

    const subject = credential['credentialSubject'];
    if (!isRecord(subject)) {
        errors.push(LAUNCH_ERROR.missingCredentialSubject);
        return errors;
    }
    if (!hasText(subject['id'])) {
        errors.push(LAUNCH_ERROR.missingCredentialProductId);
    } else if (hasText(productId) && subject['id'] !== productId) {
        errors.push(LAUNCH_ERROR.productMismatch);
    }
    const label = subject['gx:labelLevel'];
    if (!hasText(label)) {
        errors.push(LAUNCH_ERROR.missingLabelLevel);
    } else if (typeof label !== 'string' || !LABELS.includes(label.trim().toUpperCase())) {
        errors.push(LAUNCH_ERROR.unsupportedLabelLevel);
    }
    return errors;
};

/**
 * What an offering has to meet to be launched when the marketplace asks for it: its product has a profile picture, its seller is an
 * organisation that says its country and is not just initialised, and the product carries a compliance credential that is signed with
 * the certificate that comes with it, whose holder is the issuer, for this product and with one of the labels. The credential brings
 * its own certificate and there is no trusted root yet, so what the certificate vouches for is only that it is the one that signed;
 * the marketplace chooses whether to take that (and then it is told in the log each time) or to refuse it.
 */
@Injectable()
export class LaunchRequirements {
    private readonly logger = new Logger(LaunchRequirements.name);

    constructor(
        private readonly proxy: TmfProxy,
        private readonly config: AppConfigService,
        private readonly features: FeatureFlagService
    ) {}

    /** Whether launches are checked at all. */
    enabled(): Promise<boolean> {
        return this.features.isEnabled('launchValidation');
    }

    /**
     * Everything that the offering does not meet, as codes, or nothing when it meets it. The product is the one that the caller has
     * read already, and is read here when it is not. A third party that cannot be read is a code, not a failure, because the seller
     * has to be told what is left to do; one that fails is a failure of the request.
     */
    async problems(req: Request, offering: Json, product?: Json): Promise<LaunchError[]> {
        if (offering['isBundle'] === true) {
            return [LAUNCH_ERROR.unsupportedBundle];
        }
        const ofProduct = await this.productProblems(req, offering, product);
        const ofSeller = await this.sellerProblems(req, offering);
        return [...ofProduct, ...ofSeller];
    }

    private async productProblems(req: Request, offering: Json, known?: Json): Promise<LaunchError[]> {
        let product = known;
        if (product === undefined) {
            const reference = offering['productSpecification'];
            const id = isRecord(reference) ? reference['id'] : undefined;
            if (!hasText(id)) {
                return [LAUNCH_ERROR.missingProductSpecificationId];
            }
            if (typeof id !== 'string' || !isResourceId(id)) {
                return [LAUNCH_ERROR.productSpecificationUnavailable];
            }
            product = await this.read(req, 'tmforum.catalog', `/productSpecification/${encodeURIComponent(id)}`);
            if (product === undefined) {
                return [LAUNCH_ERROR.productSpecificationUnavailable];
            }
        }
        const errors: LaunchError[] = [];
        if (!hasText(product['id'])) {
            errors.push(LAUNCH_ERROR.missingProductSpecificationId);
        }
        if (!hasProfilePicture(product)) {
            errors.push(LAUNCH_ERROR.missingProfilePicture);
        }
        return [...errors, ...this.credentialProblems(product)];
    }

    private async sellerProblems(req: Request, offering: Json): Promise<LaunchError[]> {
        const sellerId = this.organizationSeller(offering);
        if (sellerId === undefined) {
            return [LAUNCH_ERROR.missingSellerOrganization];
        }
        const organization = isResourceId(sellerId)
            ? await this.read(req, 'tmforum.party', `/organization/${encodeURIComponent(sellerId)}`)
            : undefined;
        if (organization === undefined) {
            return [LAUNCH_ERROR.sellerOrganizationUnavailable];
        }
        const errors: LaunchError[] = [];
        const characteristics = Array.isArray(organization['partyCharacteristic'])
            ? organization['partyCharacteristic']
            : [];
        if (
            !characteristics.some((one) => isRecord(one) && lower(one['name']) === 'country' && hasText(one['value']))
        ) {
            errors.push(LAUNCH_ERROR.missingOrganizationCountry);
        }
        if (lower(organization['status']) === 'initialized') {
            errors.push(LAUNCH_ERROR.organizationInitialized);
        }
        return errors;
    }

    private organizationSeller(offering: Json): string | undefined {
        const found = partiesInRole(offering['relatedParty'], this.config.auth.roles.seller).find(
            (party) =>
                typeof party['id'] === 'string' &&
                (lower(party['@referredType']) === 'organization' || party['id'].toLowerCase().includes('organization'))
        );
        return found === undefined ? undefined : (found['id'] as string);
    }

    /** A record of a third party, or nothing when it does not answer with one. */
    private async read(
        req: Request,
        upstream: 'tmforum.catalog' | 'tmforum.party',
        path: string
    ): Promise<Json | undefined> {
        const response = await this.proxy.send(req, { upstream, path, method: 'GET', search: '' });
        const found = parseJson(response.body);
        return response.status < 400 && isRecord(found) ? found : undefined;
    }

    private credentialProblems(product: Json): LaunchError[] {
        const characteristics = Array.isArray(product['productSpecCharacteristic'])
            ? product['productSpecCharacteristic']
            : [];
        const found = characteristics.filter(
            (characteristic) => isRecord(characteristic) && lower(characteristic['name']) === 'compliance:vc'
        ) as Json[];
        if (found.length > 1) {
            return [LAUNCH_ERROR.multipleComplianceCredentials];
        }
        const values = found[0]?.['productSpecCharacteristicValue'];
        if (values != null && !Array.isArray(values)) {
            return [LAUNCH_ERROR.invalidCredentialFormat];
        }
        if (Array.isArray(values) && values.length > 1) {
            return [LAUNCH_ERROR.multipleComplianceCredentials];
        }
        const first: unknown = Array.isArray(values) ? values[0] : undefined;
        const token = isRecord(first) ? first['value'] : undefined;
        if (!hasText(token)) {
            return [LAUNCH_ERROR.missingComplianceCredential];
        }
        return typeof token === 'string'
            ? this.tokenProblems(token.trim(), product['id'])
            : [LAUNCH_ERROR.invalidCredentialFormat];
    }

    /**
     * What is wrong with the credential. Its signature is checked first, and only with the certificate that it brings and the one
     * algorithm that is accepted; what the credential says (its dates, its issuer, its subject) is read only once it is known to be signed.
     */
    private tokenProblems(token: string, productId: unknown): LaunchError[] {
        let decoded: jwt.Jwt | null;
        try {
            decoded = jwt.decode(token, { complete: true });
        } catch {
            return [LAUNCH_ERROR.invalidCredentialFormat];
        }
        if (decoded === null || !isRecord(decoded.header)) {
            return [LAUNCH_ERROR.invalidCredentialFormat];
        }

        const errors: LaunchError[] = [];
        const certificate = certificateOf(decoded.header['x5c'], errors);
        if (!hasText(decoded.signature)) {
            errors.push(LAUNCH_ERROR.missingSignature);
        }
        if (decoded.header.alg !== 'RS256') {
            errors.push(LAUNCH_ERROR.unsupportedSignatureAlgorithm);
        }
        const verifiable = errors.length === 0;
        if (certificate !== undefined && certificate.holder === undefined) {
            errors.push(LAUNCH_ERROR.missingCertificateOrganizationId);
        }
        if (!verifiable || certificate === undefined) {
            return errors;
        }

        let payload: unknown;
        try {
            // The dates are told with the rest of what is wrong, below, so that the seller does not find them one at a time
            payload = jwt.verify(token, certificate.pem, {
                algorithms: ['RS256'],
                ignoreNotBefore: true,
                ignoreExpiration: true
            });
        } catch {
            return [...errors, LAUNCH_ERROR.invalidSignature];
        }
        if (!isRecord(payload)) {
            return [...errors, LAUNCH_ERROR.invalidCredentialFormat];
        }
        errors.push(...claimProblems(payload, productId, certificate.holder));
        if (!this.config.launchValidation.allowUntrustedCertificates) {
            errors.push(LAUNCH_ERROR.untrustedCertificate);
        } else if (errors.length === 0) {
            this.logger.warn(
                `The compliance credential of the product ${String(productId)} was taken with a certificate that is not anchored to a trusted root`
            );
        }
        return errors;
    }
}

type Json = Record<string, unknown>;

export const VALIDATION_REQUESTED_SUBJECT = 'Compliance profile validation requested';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string): string =>
    value.replaceAll(/[&<>"']/g, (character) => ENTITIES[character] ?? character);
const textOf = (value: unknown): string =>
    typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';

/**
 * The email that tells a seller that the validation of a product specification was requested. The charging backend sends it as it is, and
 * the name and the version are the seller's own writing, so every value is escaped.
 */
export const validationRequestedMessage = (specification: Json, requestedAt: Date): string => {
    const details: [string, string][] = [
        ['Product name', textOf(specification['name'])],
        ['Version', textOf(specification['version'])],
        ['Product specification ID', textOf(specification['id'])],
        ['Requested at', requestedAt.toISOString()]
    ];
    const rows = details
        .filter(([, value]) => value.length > 0)
        .map(([label, value]) => `<li><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</li>`)
        .join('');
    const name = textOf(specification['name']);
    const forProduct = name === '' ? '' : ` for <strong>${escapeHtml(name)}</strong>`;
    return [
        `<p>We have received your request to validate the compliance profile${forProduct}.</p>`,
        `<ul>${rows}</ul>`,
        '<p>The validation is now in progress. You will be able to check its status in the marketplace, ',
        'and no new validation can be requested for this product until the current one finishes.</p>'
    ].join('');
};

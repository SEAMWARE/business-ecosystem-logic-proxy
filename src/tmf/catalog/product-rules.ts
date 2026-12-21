import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../related-party';

type Json = Record<string, unknown>;

const COMPLIANCE = 'compliance:vc';

/**
 * The characteristic that tells the contract manager where the policies and credentials of a product are installed: `local` is its own PAP,
 * whatever contract manager the seller's organisation declares. It is the proxy's, not the seller's, so what comes in is dropped and the
 * proxy puts it back when its rule says so.
 */
export const CONTRACT_MANAGEMENT_TARGET = 'contractManagementTarget';
const TARGET_NAME = 'contract management target';

const isTarget = (characteristic: unknown): boolean =>
    isRecord(characteristic) &&
    (characteristic['valueType'] === CONTRACT_MANAGEMENT_TARGET || nameOf(characteristic) === TARGET_NAME);

const nameOf = (characteristic: unknown): string =>
    isRecord(characteristic) && typeof characteristic['name'] === 'string'
        ? characteristic['name'].trim().toLowerCase()
        : '';

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

/** Whether a range goes from a value that is not below where it ends, which is no range. */
const isEmptyRange = (value: unknown): boolean =>
    isRecord(value) &&
    'valueFrom' in value &&
    'valueTo' in value &&
    Number(value['valueFrom']) >= Number(value['valueTo']);

const isRange = (value: unknown): boolean => isRecord(value) && 'valueFrom' in value && 'valueTo' in value;

/**
 * Whether the characteristics of a product are fine: no name and no id twice, ranges that are ranges (one range per characteristic,
 * and not an empty one), and the compliance credential, which is not made here, as it was before. On a create there is no credential
 * to keep, so it cannot come in at all.
 */
export const validCharacteristics = (characteristics: unknown, previous: unknown[] | null): boolean => {
    if (!Array.isArray(characteristics)) {
        return false;
    }
    const names = new Set<unknown>();
    const ids = new Set<unknown>();
    const credentials: unknown[] = [];
    for (const characteristic of characteristics as unknown[]) {
        if (
            !isRecord(characteristic) ||
            names.has(characteristic['name']) ||
            (characteristic['id'] && ids.has(characteristic['id']))
        ) {
            return false;
        }
        if (nameOf(characteristic) === COMPLIANCE) {
            credentials.push(characteristic);
        }
        const values = listOf(characteristic['productSpecCharacteristicValue']);
        if ((values.length === 1 && isEmptyRange(values[0])) || (values.length > 1 && isRange(values[0]))) {
            return false;
        }
        names.add(characteristic['name']);
        if (characteristic['id']) {
            ids.add(characteristic['id']);
        }
    }
    const before =
        previous === null ? null : previous.filter((characteristic) => nameOf(characteristic) === COMPLIANCE);
    return before === null ? credentials.length === 0 : isDeepStrictEqual(credentials, before);
};

/** The ids of the characteristics that the product has and the changes leave out; nothing is removed when the changes do not send them. */
export const removedCharacteristicIds = (current: Json, changes: Json): string[] => {
    if (!Array.isArray(changes['productSpecCharacteristic'])) {
        return [];
    }
    const kept = new Set(
        listOf(changes['productSpecCharacteristic']).flatMap((characteristic) =>
            isRecord(characteristic) && characteristic['id'] ? [characteristic['id']] : []
        )
    );
    return listOf(current['productSpecCharacteristic']).flatMap((characteristic) =>
        isRecord(characteristic) &&
        !isTarget(characteristic) &&
        typeof characteristic['id'] === 'string' &&
        characteristic['id'] !== '' &&
        !kept.has(characteristic['id'])
            ? [characteristic['id']]
            : []
    );
};

/** The characteristics that say who may get the product and with what: once the product is published, they are not changed. */
const LOCKED_VALUE_TYPES = ['authorizationPolicy', 'credentialsConfiguration'];
/** Whether the changes send a different access policy or credentials configuration than the product has; nothing is changed when they send no characteristics. */
export const changesLockedCharacteristics = (current: Json, changes: Json): boolean => {
    if (!Array.isArray(changes['productSpecCharacteristic'])) {
        return false;
    }
    const lockedIn = (product: Json): unknown[] =>
        LOCKED_VALUE_TYPES.map((type) =>
            listOf(product['productSpecCharacteristic'])
                .filter((characteristic) => isRecord(characteristic) && characteristic['valueType'] === type)
                .flatMap((characteristic) =>
                    listOf((characteristic as Json)['productSpecCharacteristicValue']).map((one) =>
                        isRecord(one) ? one['value'] : undefined
                    )
                )
        );
    return !isDeepStrictEqual(lockedIn(current), lockedIn(changes));
};
/**
 * Sets the destination of what the product installs, in the characteristics the seller sends: whatever they say about it is dropped, and
 * `local` is put when the access policy names files of the file service, which this marketplace serves, so that its own PAP is the one that
 * enforces them. Nothing is done when the changes send no characteristics, since they then keep the ones the product has.
 */
export const withContractManagementTarget = (product: Json, namesFiles: boolean): void => {
    if (!Array.isArray(product['productSpecCharacteristic'])) {
        return;
    }
    const kept = listOf(product['productSpecCharacteristic']).filter((characteristic) => !isTarget(characteristic));
    if (namesFiles) {
        kept.push({
            name: 'Contract management target',
            valueType: CONTRACT_MANAGEMENT_TARGET,
            productSpecCharacteristicValue: [{ isDefault: true, value: 'local' }]
        });
    }
    product['productSpecCharacteristic'] = kept;
};

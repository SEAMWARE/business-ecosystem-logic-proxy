import type { Page, PageRequest } from './page';

type Scalar = string | number | boolean | null;

/**
 * Equality on plain values only: no operators, so request data can never turn into a query operator. A list of plain values for a field means
 * "any of them" (an empty list matches nothing); it is not an operator, since each of its items is a plain value too. A field that holds a list
 * itself (e.g. `appliesTo`) cannot be filtered.
 */
export type Filter<T> = { [K in keyof T]?: Extract<T[K], Scalar> | readonly Extract<T[K], Scalar>[] };

/** Base of every collection repository: an abstract class is the DI token, Mongoose and the fakes implement it. */
export abstract class Repository<T extends object> {
    abstract find(filter?: Filter<T>): Promise<T[]>;
    abstract findOne(filter: Filter<T>): Promise<T | undefined>;
    /** How many entities match; no filter counts them all. */
    abstract count(filter?: Filter<T>): Promise<number>;
    abstract create(entity: T): Promise<T>;
    /** Merges the fields into the first match; false when nothing matched. */
    abstract updateOne(filter: Filter<T>, fields: Partial<T>): Promise<boolean>;
    /** Returns how many entities were removed. */
    abstract deleteMany(filter: Filter<T>): Promise<number>;
    /**
     * One page of what matches, in the order asked for, and how many match in all. Texts sort without regard to case; entities that
     * sort the same stay in the order they were made, so a page never repeats or skips one.
     */
    abstract page(filter: Filter<T>, request: PageRequest<keyof T & string>): Promise<Page<T>>;
    /** The values that a field has among what matches, once each and in no particular order. */
    abstract distinct<K extends keyof T & string>(field: K, filter?: Filter<T>): Promise<T[K][]>;
}

const isScalar = (value: unknown): value is Scalar =>
    value === null || ['string', 'number', 'boolean'].includes(typeof value);

const isAnyOf = (value: unknown): value is readonly Scalar[] => Array.isArray(value) && value.every(isScalar);

const assertFieldName = (name: string): void => {
    if (name === '_id' || name.startsWith('$') || name.includes('.')) {
        throw new Error(`Invalid field name "${name}"`);
    }
};

export const assertSafeFilter = (filter: object): void => {
    for (const [name, value] of Object.entries(filter)) {
        assertFieldName(name);
        if (!isScalar(value) && !isAnyOf(value)) {
            throw new Error(`Filter on "${name}" must be a plain value or a list of plain values`);
        }
    }
};

/** Whether the filter asks for "any of" a list of values on this field, rather than for one value. */
export const isAnyOfFilter = isAnyOf;

export const assertSafeFields = (fields: object): void => {
    Object.keys(fields).forEach(assertFieldName);
};

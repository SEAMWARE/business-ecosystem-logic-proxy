import type { Model } from 'mongoose';
import { Page, type PageRequest } from './page';
import { assertSafeFields, assertSafeFilter, isAnyOfFilter, Repository, type Filter } from './repository';

const withoutMongoId = <T>(raw: Record<string, unknown>): T => {
    const { _id, ...rest } = raw;
    void _id;
    return rest as T;
};

/** The filter as a Mongo query: a list of values becomes `$in`, which is the only operator that is ever made, and from a list of plain values. */
const queryOf = <T>(filter: Filter<T>): Record<string, unknown> =>
    Object.fromEntries(
        Object.entries(filter).map(([name, value]) => [name, isAnyOfFilter(value) ? { $in: value } : value])
    );

/** Generic Mongoose implementation; a concrete repository only names its model. */
export abstract class MongooseRepository<T extends object> extends Repository<T> {
    protected constructor(protected readonly model: Model<T>) {
        super();
    }

    async find(filter: Filter<T> = {}): Promise<T[]> {
        assertSafeFilter(filter);
        const found = await this.model.find(queryOf(filter)).lean<Record<string, unknown>[]>();
        return found.map((raw) => withoutMongoId<T>(raw));
    }

    async findOne(filter: Filter<T>): Promise<T | undefined> {
        assertSafeFilter(filter);
        const found = await this.model.findOne(queryOf(filter)).lean<Record<string, unknown>>();
        return found === null ? undefined : withoutMongoId<T>(found);
    }

    async count(filter: Filter<T> = {}): Promise<number> {
        assertSafeFilter(filter);
        return this.model.countDocuments(queryOf(filter));
    }

    async create(entity: T): Promise<T> {
        const created = await this.model.create(entity);
        return withoutMongoId<T>(created.toObject() as Record<string, unknown>);
    }

    async updateOne(filter: Filter<T>, fields: Partial<T>): Promise<boolean> {
        assertSafeFilter(filter);
        assertSafeFields(fields);
        const result = await this.model.updateOne(queryOf(filter), { $set: fields });
        return result.matchedCount > 0;
    }

    async deleteMany(filter: Filter<T>): Promise<number> {
        assertSafeFilter(filter);
        const result = await this.model.deleteMany(queryOf(filter));
        return result.deletedCount;
    }

    async page(filter: Filter<T>, request: PageRequest<keyof T & string>): Promise<Page<T>> {
        assertSafeFilter(filter);
        assertSafeFields({ [request.sort.field]: true });
        const query = this.withContains(filter, request.contains);
        const [found, total] = await Promise.all([
            this.model
                .find(query)
                // A collation of strength 2 compares texts without regard to case; the Mongo id breaks a tie in the order they were made
                .collation({ locale: 'en', strength: 2 })
                .sort({ [request.sort.field]: request.sort.direction === 'desc' ? -1 : 1, _id: 1 })
                .skip(request.offset)
                .limit(request.limit)
                .lean<Record<string, unknown>[]>(),
            this.model.countDocuments(query)
        ]);
        return new Page(
            found.map((raw) => withoutMongoId<T>(raw)),
            total
        );
    }

    async distinct<K extends keyof T & string>(field: K, filter: Filter<T> = {}): Promise<T[K][]> {
        assertSafeFilter(filter);
        assertSafeFields({ [field]: true });
        return (await this.model.distinct(field, queryOf(filter))) as T[K][];
    }

    /** The filter plus, when asked, that the field has the text: escaped, so that the text is never a pattern, and without regard to case. */
    private withContains(
        filter: Filter<T>,
        contains: PageRequest<keyof T & string>['contains']
    ): Record<string, unknown> {
        if (contains === undefined || contains.text === '') {
            return queryOf(filter);
        }
        assertSafeFields({ [contains.field]: true });
        return {
            ...queryOf(filter),
            [contains.field]: { $regex: contains.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' }
        };
    }
}

import { Page, type PageRequest } from '../persistence/page';
import { assertSafeFields, assertSafeFilter, isAnyOfFilter, Repository, type Filter } from '../persistence/repository';

/** How two values of a field sort: numbers as numbers, texts without regard to case (as the collation of the Mongo repository does). */
const text = (value: unknown): string =>
    typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
const compare = (a: unknown, b: unknown): number =>
    typeof a === 'number' && typeof b === 'number'
        ? a - b
        : text(a).localeCompare(text(b), 'en', { sensitivity: 'accent' });

/** Fake for service tests; follows the same rules as the Mongoose repository, including the filter checks. */
export class InMemoryRepository<T extends object> extends Repository<T> {
    private entities: T[] = [];

    private matches(entity: T, filter: Filter<T>): boolean {
        assertSafeFilter(filter);
        return Object.entries(filter).every(([name, value]) => {
            const held = (entity as Record<string, unknown>)[name];
            // A list of values means any of them, and an empty one matches nothing
            return isAnyOfFilter(value) ? value.includes(held as never) : held === value;
        });
    }

    async find(filter: Filter<T> = {}): Promise<T[]> {
        // Checked before anything is looked at, as the Mongo repository does: with nothing kept a bad filter was not noticed
        assertSafeFilter(filter);
        return this.entities.filter((entity) => this.matches(entity, filter)).map((entity) => ({ ...entity }));
    }

    async findOne(filter: Filter<T>): Promise<T | undefined> {
        return (await this.find(filter))[0];
    }

    async count(filter: Filter<T> = {}): Promise<number> {
        return (await this.find(filter)).length;
    }

    async create(entity: T): Promise<T> {
        this.entities.push({ ...entity });
        return { ...entity };
    }

    async updateOne(filter: Filter<T>, fields: Partial<T>): Promise<boolean> {
        assertSafeFields(fields);
        const target = this.entities.find((entity) => this.matches(entity, filter));
        if (target !== undefined) {
            Object.assign(target, fields);
        }
        return target !== undefined;
    }

    async deleteMany(filter: Filter<T>): Promise<number> {
        const before = this.entities.length;
        this.entities = this.entities.filter((entity) => !this.matches(entity, filter));
        return before - this.entities.length;
    }

    async page(filter: Filter<T>, request: PageRequest<keyof T & string>): Promise<Page<T>> {
        assertSafeFields({ [request.sort.field]: true });
        const sign = request.sort.direction === 'desc' ? -1 : 1;
        // `toSorted` is stable: what sorts the same stays in the order it was made
        const needle = request.contains?.text.toLowerCase() ?? '';
        const kept = (await this.find(filter)).filter(
            (entity) =>
                request.contains === undefined ||
                text((entity as Record<string, unknown>)[request.contains.field])
                    .toLowerCase()
                    .includes(needle)
        );
        const sorted = kept.toSorted(
            (a, b) =>
                sign *
                compare(
                    (a as Record<string, unknown>)[request.sort.field],
                    (b as Record<string, unknown>)[request.sort.field]
                )
        );
        return new Page(sorted.slice(request.offset, request.offset + request.limit), sorted.length);
    }

    async distinct<K extends keyof T & string>(field: K, filter: Filter<T> = {}): Promise<T[K][]> {
        assertSafeFields({ [field]: true });
        return [...new Set((await this.find(filter)).map((entity) => entity[field]))];
    }
}

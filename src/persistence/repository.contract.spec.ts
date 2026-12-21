import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose, { type Connection, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryRepository } from '../testing/in-memory.repository';
import { MongooseRepository } from './mongoose.repository';
import type { Repository } from './repository';

type CartItem = { user: string, itemId: string, quantity: number };

class CartItemRepository extends MongooseRepository<CartItem> {
    constructor(model: Model<CartItem>) {
        super(model);
    }
}

let mongod: MongoMemoryServer;
let connection: Connection;
let model: Model<CartItem>;

beforeAll(async () => {
    mongod = await MongoMemoryServer.create({ binary: { version: '7.0.14' } });
    connection = await mongoose.createConnection(`${mongod.getUri()}bae_contract`).asPromise();
    model = connection.model<CartItem>(
        'CartItem',
        new mongoose.Schema<CartItem>(
            { user: String, itemId: String, quantity: Number },
            { collection: 'cartitems', versionKey: false }
        )
    );
});

afterAll(async () => {
    await connection.close();
    await mongod.stop();
});

beforeEach(async () => {
    await model.deleteMany({});
});

const ascending = <V extends string | number>(a: V, b: V): number => (a < b ? -1 : a > b ? 1 : 0);

const implementations: [string, () => Repository<CartItem>][] = [
    ['in-memory', () => new InMemoryRepository<CartItem>()],
    ['mongoose', () => new CartItemRepository(model)]
];

describe.each(implementations)('repository contract (%s)', (_name, build) => {
    it('stores and finds entities without leaking the Mongo id', async () => {
        const repository = build();
        await repository.create({ user: 'ana', itemId: '1', quantity: 2 });
        await repository.create({ user: 'ana', itemId: '2', quantity: 1 });
        await repository.create({ user: 'bob', itemId: '1', quantity: 5 });

        expect(await repository.find({ user: 'ana' })).toEqual([
            { user: 'ana', itemId: '1', quantity: 2 },
            { user: 'ana', itemId: '2', quantity: 1 }
        ]);
        expect(await repository.findOne({ user: 'bob', itemId: '1' })).toEqual({
            user: 'bob',
            itemId: '1',
            quantity: 5
        });
        expect(await repository.findOne({ user: 'nobody' })).toBeUndefined();
        expect(await repository.find()).toHaveLength(3);
    });

    it('counts what matches, or everything', async () => {
        const repository = build();
        await repository.create({ user: 'ana', itemId: '1', quantity: 2 });
        await repository.create({ user: 'ana', itemId: '2', quantity: 1 });
        await repository.create({ user: 'bob', itemId: '1', quantity: 5 });

        expect(await repository.count({ user: 'ana' })).toBe(2);
        expect(await repository.count()).toBe(3);
        await expect(repository.count({ user: { $ne: 'x' } } as unknown as { user: string })).rejects.toThrow(
            'plain value'
        );
    });

    it('updates the first match and reports whether there was one', async () => {
        const repository = build();
        await repository.create({ user: 'ana', itemId: '1', quantity: 2 });

        expect(await repository.updateOne({ user: 'ana', itemId: '1' }, { quantity: 9 })).toBe(true);
        expect(await repository.findOne({ user: 'ana' })).toMatchObject({ quantity: 9 });
        expect(await repository.updateOne({ user: 'zed' }, { quantity: 1 })).toBe(false);
    });

    it('deletes by filter and counts what it removed', async () => {
        const repository = build();
        await repository.create({ user: 'ana', itemId: '1', quantity: 2 });
        await repository.create({ user: 'ana', itemId: '2', quantity: 1 });
        await repository.create({ user: 'bob', itemId: '1', quantity: 5 });

        expect(await repository.deleteMany({ user: 'ana' })).toBe(2);
        expect(await repository.find()).toHaveLength(1);
    });

    describe('page', () => {
        const seed = async (repository: Repository<CartItem>) => {
            for (const [user, itemId, quantity] of [
                ['bob', 'b', 5],
                ['Alice', 'a', 3],
                ['carol', 'c', 5],
                ['ana', 'd', 1],
                ['dave', 'e', 10]
            ] as const) {
                await repository.create({ user, itemId, quantity });
            }
        };
        const users = async (
            repository: Repository<CartItem>,
            request: Parameters<Repository<CartItem>['page']>[1],
            filter = {}
        ) => (await repository.page(filter, request)).items.map((item) => item.user);

        it('gives the page asked for, in the order asked for, and how many match in all', async () => {
            const repository = build();
            await seed(repository);

            const first = await repository.page(
                {},
                { sort: { field: 'quantity', direction: 'asc' }, offset: 0, limit: 2 }
            );
            const last = await repository.page(
                {},
                { sort: { field: 'quantity', direction: 'asc' }, offset: 4, limit: 2 }
            );

            expect(first.items.map((item) => item.quantity)).toEqual([1, 3]);
            expect(last.items.map((item) => item.quantity)).toEqual([10]);
            expect([first.total, last.total]).toEqual([5, 5]);
        });

        it('sorts texts without regard to case, either way', async () => {
            const repository = build();
            await seed(repository);
            const page = (direction: 'asc' | 'desc') => ({
                sort: { field: 'user' as const, direction },
                offset: 0,
                limit: 10
            });

            expect(await users(repository, page('asc'))).toEqual(['Alice', 'ana', 'bob', 'carol', 'dave']);
            expect(await users(repository, page('desc'))).toEqual(['dave', 'carol', 'bob', 'ana', 'Alice']);
        });

        it('keeps what sorts the same in the order it was made, so that pages do not repeat or skip', async () => {
            const repository = build();
            await seed(repository);
            const request = (offset: number) => ({
                sort: { field: 'quantity' as const, direction: 'desc' as const },
                offset,
                limit: 2
            });

            const pages = [
                ...(await users(repository, request(0))),
                ...(await users(repository, request(2))),
                ...(await users(repository, request(4)))
            ];

            // quantity 5 is bob's and carol's, made in that order, in whichever direction it is sorted
            expect(pages).toEqual(['dave', 'bob', 'carol', 'Alice', 'ana']);
        });

        it('keeps only what has the text in the field, without regard to case, and takes the text as plain text', async () => {
            const repository = build();
            await seed(repository);
            const byUser = (text: string) => ({
                sort: { field: 'user' as const, direction: 'asc' as const },
                offset: 0,
                limit: 10,
                contains: { field: 'user' as const, text }
            });

            const some = await repository.page({}, byUser('AL'));
            const filtered = await repository.page({ quantity: 5 }, byUser('a'));
            const pattern = await repository.page({}, byUser('.*'));

            expect(some.items.map((item) => item.user)).toEqual(['Alice']);
            expect([some.total]).toEqual([1]);
            // The filter still applies: of the ones with 5, only carol has an `a`
            expect(filtered.items.map((item) => item.user)).toEqual(['carol']);
            // `.*` is not a pattern: nobody has those two characters
            expect(pattern.total).toBe(0);
        });

        it('counts only what the filter matches, and an empty page is not an error', async () => {
            const repository = build();
            await seed(repository);
            const request = { sort: { field: 'user' as const, direction: 'asc' as const }, offset: 0, limit: 10 };

            expect((await repository.page({ quantity: 5 }, request)).total).toBe(2);
            expect(await repository.page({ user: 'nobody' }, request)).toMatchObject({ items: [], total: 0 });
            expect((await repository.page({}, { ...request, offset: 99 })).items).toEqual([]);
        });

        it('does not leak the Mongo id, and refuses a field or a filter that is not safe', async () => {
            const repository = build();
            await seed(repository);
            const request = { sort: { field: 'user' as const, direction: 'asc' as const }, offset: 0, limit: 1 };

            expect((await repository.page({}, request)).items[0]).toEqual({ user: 'Alice', itemId: 'a', quantity: 3 });
            await expect(
                repository.page({}, { ...request, sort: { field: '$where' as 'user', direction: 'asc' } })
            ).rejects.toThrow('Invalid field name');
            await expect(
                repository.page({ user: { $ne: 'x' } } as unknown as { user: string }, request)
            ).rejects.toThrow('plain value');
        });
    });

    describe('distinct', () => {
        it('gives the values a field has, once each, among what matches', async () => {
            const repository = build();
            for (const [user, itemId, quantity] of [
                ['ana', '1', 5],
                ['ana', '2', 5],
                ['bob', '3', 7],
                ['bob', '4', 9]
            ] as const) {
                await repository.create({ user, itemId, quantity });
            }

            expect((await repository.distinct('quantity')).toSorted(ascending)).toEqual([5, 7, 9]);
            expect((await repository.distinct('user', { quantity: 5 })).toSorted(ascending)).toEqual(['ana']);
            expect(await repository.distinct('user', { user: 'nobody' })).toEqual([]);
        });

        it('refuses a field that is not safe, and a filter that is not a plain value', async () => {
            const repository = build();

            await expect(repository.distinct('$where' as 'user')).rejects.toThrow('Invalid field name');
            await expect(
                repository.distinct('user', { user: { $ne: 'x' } } as unknown as { user: string })
            ).rejects.toThrow('plain value');
        });
    });

    describe('a list of values for a field', () => {
        const seed = async (repository: Repository<CartItem>) => {
            for (const [user, itemId, quantity] of [
                ['ana', '1', 5],
                ['bob', '2', 5],
                ['carol', '3', 7],
                ['ana', '4', 9]
            ] as const) {
                await repository.create({ user, itemId, quantity });
            }
        };
        const page = { sort: { field: 'itemId' as const, direction: 'asc' as const }, offset: 0, limit: 10 };

        it('means any of them, in find, findOne and count, and one value in the list is the same as that value', async () => {
            const repository = build();
            await seed(repository);

            expect((await repository.find({ user: ['ana', 'bob'] })).map((item) => item.itemId).toSorted(ascending)).toEqual([
                '1',
                '2',
                '4'
            ]);
            expect(await repository.count({ user: ['ana', 'carol'] })).toBe(3);
            expect(await repository.findOne({ user: ['zed', 'carol'] })).toMatchObject({ itemId: '3' });
            expect(await repository.find({ user: ['ana'] })).toEqual(await repository.find({ user: 'ana' }));
        });

        it('matches nothing when it is empty, whatever the operation', async () => {
            const repository = build();
            await seed(repository);

            expect(await repository.find({ user: [] })).toEqual([]);
            expect(await repository.count({ user: [] })).toBe(0);
            expect(await repository.page({ user: [] }, page)).toMatchObject({ items: [], total: 0 });
            expect(await repository.updateOne({ user: [] }, { quantity: 1 })).toBe(false);
            expect(await repository.deleteMany({ user: [] })).toBe(0);
            expect(await repository.find()).toHaveLength(4);
        });

        it('combines with the other fields of the filter, and with the search of a page, which counts what it returns', async () => {
            const repository = build();
            await seed(repository);

            const found = await repository.page({ user: ['ana', 'bob'], quantity: 5 }, page);
            expect(found.items.map((item) => item.itemId)).toEqual(['1', '2']);
            expect(found.total).toBe(2);

            const searched = await repository.page(
                { user: ['ana', 'bob'] },
                { ...page, limit: 1, contains: { field: 'itemId', text: '4' } }
            );
            expect(searched.items.map((item) => item.itemId)).toEqual(['4']);
            expect(searched.total).toBe(1);

            const second = await repository.page({ user: ['ana', 'bob', 'carol'] }, { ...page, offset: 3, limit: 2 });
            expect(second.items.map((item) => item.itemId)).toEqual(['4']);
            expect(second.total).toBe(4);
        });

        it('updates, deletes and gives the distinct values among what it matches', async () => {
            const repository = build();
            await seed(repository);

            expect((await repository.distinct('quantity', { user: ['ana', 'bob'] })).toSorted(ascending)).toEqual([5, 9]);
            expect(await repository.updateOne({ user: ['zed', 'bob'] }, { quantity: 1 })).toBe(true);
            expect(await repository.findOne({ itemId: '2' })).toMatchObject({ quantity: 1 });
            expect(await repository.deleteMany({ user: ['ana', 'carol'] })).toBe(3);
            expect((await repository.find()).map((item) => item.user)).toEqual(['bob']);
        });

        it('is not a way to smuggle an operator in: every item has to be a plain value', async () => {
            const repository = build();
            await repository.create({ user: 'ana', itemId: '1', quantity: 2 });

            for (const user of [[{ $ne: 'nobody' }], [['ana']], [undefined]]) {
                const injected = { user } as unknown as { user: string[] };
                await expect(repository.find(injected)).rejects.toThrow('plain value');
                await expect(repository.deleteMany(injected)).rejects.toThrow('plain value');
            }
            expect(await repository.find()).toHaveLength(1);
        });
    });

    it('refuses query operators smuggled in as filter values', async () => {
        const repository = build();
        await repository.create({ user: 'ana', itemId: '1', quantity: 2 });
        const injected = { user: { $ne: 'nobody' } } as unknown as { user: string };

        await expect(repository.find(injected)).rejects.toThrow('plain value');
        await expect(repository.deleteMany(injected)).rejects.toThrow('plain value');
        expect(await repository.find()).toHaveLength(1);
    });

    it('refuses operator or nested-path field names', async () => {
        const repository = build();
        await repository.create({ user: 'ana', itemId: '1', quantity: 2 });

        await expect(
            repository.updateOne({ user: 'ana' }, { $where: 'x' } as unknown as Partial<CartItem>)
        ).rejects.toThrow('Invalid field name');
    });
});

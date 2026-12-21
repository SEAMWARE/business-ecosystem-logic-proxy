import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfigService } from '../config/app-config.service';
import { SYSTEM_OWNER } from '../templates/system-owner';
import { InMemoryRepository } from '../testing/in-memory.repository';
import { PolicyTemplateDefaultsService } from './policy-template-defaults.service';
import type { PolicyTemplateRepository } from './policy-template.repository';
import type { PolicyTemplate } from './policy-template.schema';

const POLICY = {
    '@context': { odrl: 'http://www.w3.org/ns/odrl/2/' },
    '@type': 'odrl:Policy',
    'odrl:permission': { 'odrl:action': { '@id': 'odrl:read' } }
};
const ENTRY = { name: 'Read only', description: 'Only reads', appliesTo: ['api'], odrl: POLICY };

const warnings: string[] = [];
const logger = {
    setContext: () => undefined,
    info: () => undefined,
    warn: (message: string) => warnings.push(message)
};

let kept: InMemoryRepository<PolicyTemplate>;
let defaults: PolicyTemplateDefaultsService;
const apply = (entries: Record<string, unknown>) => defaults.apply(entries);
const platformRecords = () => kept.find({ ownerId: SYSTEM_OWNER });

beforeEach(() => {
    warnings.length = 0;
    kept = new InMemoryRepository<PolicyTemplate>();
    defaults = new PolicyTemplateDefaultsService(
        { policyTemplates: { enabled: true, defaults: {} } } as unknown as AppConfigService,
        kept as unknown as PolicyTemplateRepository,
        logger as never
    );
});

describe('the predefined policies that the platform ships', () => {
    it('makes one template of the platform for each entry, read-only, enabled, with a stable id', async () => {
        await apply({ 'read-only': ENTRY });

        const [made] = await platformRecords();
        expect(made).toMatchObject({
            id: 'default:read-only',
            ownerId: SYSTEM_OWNER,
            name: 'Read only',
            description: 'Only reads',
            appliesTo: ['api'],
            placeholders: [],
            readOnly: true,
            enabled: true,
            version: 1
        });
        expect(JSON.parse(made!.policyJson)).toEqual(POLICY);
    });

    it('does nothing the second time, and keeps what an administrator switched off', async () => {
        await apply({ 'read-only': ENTRY });
        await kept.updateOne({ id: 'default:read-only' }, { enabled: false });
        const first = (await platformRecords())[0]!;

        await apply({ 'read-only': ENTRY });

        const [again] = await platformRecords();
        expect(await platformRecords()).toHaveLength(1);
        expect(again).toEqual(first);
        expect(again).toMatchObject({ enabled: false, version: 1 });
    });

    it('updates an entry that changed and goes up its version, still keeping the switch', async () => {
        await apply({ 'read-only': ENTRY });
        await kept.updateOne({ id: 'default:read-only' }, { enabled: false });

        await apply({ 'read-only': { ...ENTRY, name: 'Only read', appliesTo: ['api', 'dataset'] } });

        expect(await platformRecords()).toMatchObject([
            { name: 'Only read', appliesTo: ['api', 'dataset'], version: 2, enabled: false, readOnly: true }
        ]);
    });

    it('takes away what the configuration does not have any more: removed, `enabled: false` or `null`', async () => {
        await apply({
            a: { ...ENTRY, name: 'A' },
            b: { ...ENTRY, name: 'B' },
            c: { ...ENTRY, name: 'C' },
            d: { ...ENTRY, name: 'D' }
        });

        await apply({ a: { ...ENTRY, name: 'A' }, b: { enabled: false }, c: null });

        expect((await platformRecords()).map((record) => record.id)).toEqual(['default:a']);
    });

    it('never touches what an administrator made, or what somebody owns', async () => {
        const base = {
            policyJson: '{}',
            placeholders: [],
            naturalLanguage: '',
            appliesTo: [],
            version: 1,
            createdAt: 'x',
            updatedAt: 'x'
        };
        await kept.create({
            ...base,
            id: 'uuid-1',
            ownerId: SYSTEM_OWNER,
            name: 'Made by an administrator',
            readOnly: false,
            enabled: true
        } as PolicyTemplate);
        await kept.create({
            ...base,
            id: 'default:mine',
            ownerId: 'u-ana',
            name: 'Ana',
            readOnly: false,
            enabled: true
        } as PolicyTemplate);

        await apply({});

        expect(await kept.count()).toBe(2);
    });

    it('is a layered configuration: `enabled: true` is not needed, and a layer can switch an entry off by itself', async () => {
        await apply({ 'read-only': { ...ENTRY, enabled: true }, other: { ...ENTRY, name: 'Other' } });
        expect(await platformRecords()).toHaveLength(2);

        await apply({ 'read-only': { enabled: false }, other: { ...ENTRY, name: 'Other' } });

        expect((await platformRecords()).map((record) => record.id)).toEqual(['default:other']);
    });

    it('ignores an entry with nothing in it, with a warning, and does not stop', async () => {
        await apply({ empty: {}, 'read-only': ENTRY });

        expect((await platformRecords()).map((record) => record.id)).toEqual(['default:read-only']);
        expect(warnings.join(' ')).toContain('policyTemplates.defaults.empty');
    });

    it('stops with the key in the message when an entry is not valid, and changes nothing', async () => {
        await apply({ 'read-only': ENTRY });

        for (const bad of [
            { odrl: POLICY },
            { name: 'No policy' },
            { name: 'List', odrl: [] },
            'text',
            { name: 'Bad', odrl: POLICY, placeholders: [{ key: 'X', name: 'X', type: 'string' }] }
        ]) {
            await expect(apply({ 'read-only': ENTRY, broken: bad })).rejects.toThrow('policyTemplates.defaults.broken');
        }
        expect((await platformRecords()).map((record) => record.id)).toEqual(['default:read-only']);
    });

    it('refuses two entries with the same name', async () => {
        await expect(apply({ one: ENTRY, two: { ...ENTRY, name: 'read ONLY' } })).rejects.toThrow(
            'policyTemplates.defaults.two has the same name as one'
        );
    });

    it('keeps the placeholders and the natural language of an entry, and refuses a placeholder that has no token', async () => {
        const withValues = {
            name: 'Limited',
            odrl: { ...POLICY, 'odrl:uid': 'urn:{{TARGET}}' },
            naturalLanguage: 'Up to {{TARGET}}',
            placeholders: [{ key: 'TARGET', name: 'Target', type: 'string' }]
        };

        await expect(apply({ limited: { ...withValues, placeholders: [] } })).rejects.toThrow(
            'policyTemplates.defaults.limited'
        );

        await apply({ limited: withValues });
        expect(await platformRecords()).toMatchObject([
            { naturalLanguage: 'Up to {{TARGET}}', placeholders: [{ key: 'TARGET', name: 'Target', type: 'string' }] }
        ]);
    });
});

describe('the start-up of the predefined policies', () => {
    const started = (defaults: Record<string, unknown>) =>
        new PolicyTemplateDefaultsService(
            { policyTemplates: { enabled: true, defaults } } as unknown as AppConfigService,
            kept as unknown as PolicyTemplateRepository,
            logger as never
        );

    it('does not hold the server while the store does not answer, and goes on loading until it does', async () => {
        vi.useFakeTimers();
        try {
            const service = started({ 'read-only': ENTRY });
            vi.spyOn(kept, 'findOne').mockRejectedValueOnce(new Error('MongoDB is down'));

            const start = service.onApplicationBootstrap();
            await vi.advanceTimersByTimeAsync(1000);
            await start;
            expect(await platformRecords()).toEqual([]);

            await vi.advanceTimersByTimeAsync(5000);
            expect(await platformRecords()).toHaveLength(1);
            service.onApplicationShutdown();
        } finally {
            vi.useRealTimers();
        }
    });

    it('still stops the start-up for an entry that is not valid, without asking the store', async () => {
        const findOne = vi.spyOn(kept, 'findOne');

        await expect(started({ bad: { name: '' } }).onApplicationBootstrap()).rejects.toThrow(
            'policyTemplates.defaults.bad'
        );
        expect(findOne).not.toHaveBeenCalled();
    });
});

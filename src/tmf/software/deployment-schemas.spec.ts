import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { DomainError } from '../../common/domain-error';
import type { AppConfigService } from '../../config/app-config.service';
import { DeploymentSchemas } from './deployment-schemas';

// A copy of the published v1 schema, served by the fake fetch in place of the real address
const SCHEMA = readFileSync(join(__dirname, 'fixtures/deployment-definition.v1.json'), 'utf8');
const BASE = 'https://tm-forum-model-66feba.pages.o-cei.eu/schemas/';
const SCHEMA_URL = `${BASE}v1/deployment-definition.json`;
const LEGACY_URL =
    'https://gist.githubusercontent.com/vramperez/e50df47dde789a05e0a4bdca39cf7349/raw/057beb0c9cd8aae6e5d5fbd8841c8035b5304996/deployment-definition.json';

// Values taken from the examples of the model (a chart of hello-world and a support package of opennebula with lxc)
const helm = (): Record<string, unknown> => ({
    type: 'helm',
    version: '1.0',
    properties: {
        repository: 'https://helm.github.io/examples',
        chart: 'examples/hello-world',
        version: '0.1.0',
        values: 'replicaCount: 1',
        enforcedValues: 'image:\n  tag: 1.16.0'
    }
});
const lxc = (): { type: string; version: string; properties: Record<string, unknown> } => ({
    type: 'opennebula',
    version: '1.0',
    properties: {
        backend: 'lxc',
        templateId: 237,
        servicePort: 80,
        healthCheck: { protocol: 'http', port: 80, path: '/', expectedStatus: 200 },
        timeoutSeconds: 600,
        enforcedValues: { templateId: 237 }
    }
});

const config = { catalog: { deploymentDefinitionSchema: SCHEMA_URL, schemaAllowList: [BASE] } } as AppConfigService;
const answer = (body: string, status = 200): Promise<Response> => Promise.resolve(new Response(body, { status }));

let schemas: DeploymentSchemas;
let fetcher: MockInstance<typeof fetch>;

beforeEach(() => {
    schemas = new DeploymentSchemas(config);
    fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(() => answer(SCHEMA));
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('a deployment definition that points to a schema', () => {
    it.each([
        ['a chart', helm()],
        ['an opennebula package with lxc', lxc()]
    ])('is checked against it for %s, which is fetched without following redirects', async (_name, definition) => {
        await expect(schemas.check({ definition, schemaLocation: SCHEMA_URL })).resolves.toBeUndefined();

        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher.mock.calls[0]?.[0]).toBe(SCHEMA_URL);
        expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
    });

    it('is refused with 422 and the errors that matter, not the ones of the branches that were never meant', async () => {
        const definition = lxc();
        delete definition.properties['templateId'];
        delete definition.properties['enforcedValues'];

        const failure = await schemas.check({ definition, schemaLocation: SCHEMA_URL }).then(
            () => undefined,
            (error: unknown) => error as DomainError
        );

        expect(failure?.status).toBe(422);
        expect(failure?.message).toContain(`deploymentDefinition does not match the schema ${SCHEMA_URL}`);
        expect(failure?.message).toContain("/properties must have required property 'templateId'");
        expect(failure?.message).not.toContain('repository');
        expect(failure?.message).not.toContain('image');
    });

    it('is refused with 422 when what it has is not in the schema', async () => {
        const definition = helm();
        (definition['properties'] as Record<string, unknown>)['unexpected'] = true;

        await expect(schemas.check({ definition, schemaLocation: SCHEMA_URL })).rejects.toMatchObject({
            status: 422,
            message: expect.stringContaining('/properties must NOT have additional properties (unexpected)') as string
        });
    });

    it('is fetched and compiled once, however many definitions follow it and even when they come together', async () => {
        await Promise.all([
            schemas.check({ definition: helm(), schemaLocation: SCHEMA_URL }),
            schemas.check({ definition: lxc(), schemaLocation: SCHEMA_URL })
        ]);
        await schemas.check({ definition: lxc(), schemaLocation: SCHEMA_URL });

        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('is the one of the configuration, or one under a prefix of the allow list, written however the client likes', async () => {
        await schemas.check({ definition: helm(), schemaLocation: `${BASE}v1/../v1/deployment-definition.json` });
        await schemas.check({
            definition: helm(),
            schemaLocation: 'HTTPS://TM-FORUM-MODEL-66FEBA.PAGES.O-CEI.EU/schemas/v1/deployment-definition.json'
        });

        expect(fetcher).toHaveBeenCalledTimes(1);
    });
});

describe('a schema location that the proxy would not fetch', () => {
    it.each([
        ['a host that is not in the allow list', 'https://evil.example.com/schemas/v1/deployment-definition.json'],
        ['a path that leaves the allowed one', `${BASE}../uploads/schema.json`],
        [
            'a name that only starts like the allowed place',
            'https://tm-forum-model-66feba.pages.o-cei.eu/schemas-other/schema.json'
        ],
        [
            'a host that only starts like the allowed one',
            'https://tm-forum-model-66feba.pages.o-cei.eu.evil.example.com/schemas/v1/x.json'
        ],
        ['credentials', 'https://tm-forum-model-66feba.pages.o-cei.eu@evil.example.com/schemas/v1/x.json'],
        ['something that is not an address', 'not an address'],
        ['something that is not a string', { $ref: SCHEMA_URL }]
    ])('is refused with 422, and nothing is fetched, for %s', async (_name, schemaLocation) => {
        await expect(schemas.check({ definition: helm(), schemaLocation })).rejects.toMatchObject({
            status: 422,
            message: expect.stringContaining(`is not an allowed schema location; use ${SCHEMA_URL}`) as string
        });
        expect(fetcher).not.toHaveBeenCalled();
    });

    it('is accepted without the schema when it is one of the gists of before, and when there is none', async () => {
        await expect(schemas.check({ definition: helm(), schemaLocation: LEGACY_URL })).resolves.toBeUndefined();
        await expect(schemas.check({ definition: helm(), schemaLocation: undefined })).resolves.toBeUndefined();
        await expect(schemas.check({ definition: helm(), schemaLocation: '' })).resolves.toBeUndefined();

        expect(fetcher).not.toHaveBeenCalled();
    });
});

describe('an allow list with a free label at the start of the host', () => {
    const allowing = (prefix: string): DeploymentSchemas =>
        new DeploymentSchemas({
            catalog: {
                deploymentDefinitionSchema: 'https://schemas.example.org/v1/deployment-definition.json',
                schemaAllowList: [prefix]
            }
        } as AppConfigService);
    const PLACE = 'https://*.pages.example.org/schemas/';

    it.each([
        ['a project of the domain', 'https://model-1.pages.example.org/schemas/v1/deployment-definition.json'],
        ['one written in capitals', 'HTTPS://Model-2.Pages.Example.org/schemas/v1/deployment-definition.json']
    ])('takes %s', async (_name, schemaLocation) => {
        await expect(allowing(PLACE).check({ definition: helm(), schemaLocation })).resolves.toBeUndefined();

        expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['the domain itself', 'https://pages.example.org/schemas/v1/x.json'],
        ['a host with more than one label where the free one is', 'https://a.b.pages.example.org/schemas/v1/x.json'],
        ['a host that only ends like the domain', 'https://evilpages.example.org/schemas/v1/x.json'],
        ['another scheme', 'http://model-1.pages.example.org/schemas/v1/x.json'],
        ['another port', 'https://model-1.pages.example.org:8443/schemas/v1/x.json'],
        ['credentials', 'https://user:secret@model-1.pages.example.org/schemas/v1/x.json'],
        ['a path that leaves the directory', 'https://model-1.pages.example.org/schemas/../other/x.json'],
        ['a directory that only starts like the allowed one', 'https://model-1.pages.example.org/schemas-other/x.json'],
        ['the domain in the path of another host', 'https://evil.example.com/.pages.example.org/schemas/x.json']
    ])('refuses %s, and nothing is fetched', async (_name, schemaLocation) => {
        await expect(allowing(PLACE).check({ definition: helm(), schemaLocation })).rejects.toMatchObject({
            status: 422
        });

        expect(fetcher).not.toHaveBeenCalled();
    });

    it('takes any path of the host when the place has none', async () => {
        await expect(
            allowing('https://*.pages.example.org').check({
                definition: helm(),
                schemaLocation: 'https://model-1.pages.example.org/any/schema.json'
            })
        ).resolves.toBeUndefined();
    });
});

describe('a schema that cannot be had', () => {
    it('is refused with 503 when it is not answered well, and fetched again by the next definition', async () => {
        fetcher.mockImplementationOnce(() => answer('Bad Gateway', 502));

        await expect(schemas.check({ definition: helm(), schemaLocation: SCHEMA_URL })).rejects.toMatchObject({
            status: 503,
            message: expect.stringContaining('could not be retrieved') as string
        });
        await expect(schemas.check({ definition: helm(), schemaLocation: SCHEMA_URL })).resolves.toBeUndefined();

        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it('is refused with 503 when the address does not answer or sends a redirect', async () => {
        fetcher.mockImplementationOnce(() => Promise.reject(new TypeError('fetch failed')));

        await expect(schemas.check({ definition: helm(), schemaLocation: SCHEMA_URL })).rejects.toMatchObject({
            status: 503
        });
    });

    it('is refused with 503 when it is larger than a schema of the model can be', async () => {
        fetcher.mockImplementationOnce(() => answer('x'.repeat(1024 * 1024 + 1)));

        await expect(schemas.check({ definition: helm(), schemaLocation: SCHEMA_URL })).rejects.toMatchObject({
            status: 503
        });
    });

    it.each([
        ['is not JSON', 'this is not json'],
        ['is not a schema', '{"type": 42}']
    ])('is refused with 500 when what was fetched %s', async (_name, body) => {
        fetcher.mockImplementationOnce(() => answer(body));

        await expect(schemas.check({ definition: helm(), schemaLocation: SCHEMA_URL })).rejects.toMatchObject({
            status: 500,
            message: expect.stringContaining('is not a valid JSON Schema') as string
        });
    });
});

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfigService } from '../config/app-config.service';
import { ContractManagerClient, type RemoteContractManager } from './contract-manager.client';

const REMOTE: RemoteContractManager = {
    address: 'https://cm.central.example',
    clientId: 'did:web:acme',
    scope: ['a', 'b']
};
const TEMPLATE = { id: 't1', name: 'T', odrl: { a: 1 }, placeholders: [] };

interface Seen {
    method: string;
    url: string;
    body: unknown;
}
let seen: Seen[];
let answer: { status: number; body?: unknown };
let server: Server;
let client: ContractManagerClient;

beforeAll(async () => {
    server = createServer((req: IncomingMessage, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString();
            seen.push({
                method: req.method ?? '',
                url: req.url ?? '',
                body: text === '' ? undefined : JSON.parse(text)
            });
            res.statusCode = answer.status;
            res.setHeader('content-type', 'application/json');
            res.end(answer.body === undefined ? '' : JSON.stringify(answer.body));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    client = new ContractManagerClient({
        policyTemplates: { enabled: true, url, timeoutMs: 2000 }
    } as AppConfigService);
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
    seen = [];
    answer = { status: 200, body: TEMPLATE };
});

describe('ContractManagerClient', () => {
    it('lists a page at its own PAP when there is no remote', async () => {
        answer = { status: 200, body: [TEMPLATE] };
        expect(await client.listTemplates(2, 5)).toHaveLength(1);
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/pap/template?page=2&pageSize=5' });
    });

    it('asks for the remote in the query of a read, repeating the scope', async () => {
        answer = { status: 200, body: [] };
        await client.listTemplates(0, 20, REMOTE);
        answer = { status: 200, body: TEMPLATE };
        await client.getTemplate('a/b', REMOTE);
        const first = new URL(`http://x${seen[0]?.url}`);
        expect(first.searchParams.get('cmAddress')).toBe(REMOTE.address);
        expect(first.searchParams.get('cmClientId')).toBe(REMOTE.clientId);
        expect(first.searchParams.getAll('cmScope')).toEqual(['a', 'b']);
        expect(seen[1]?.url).toMatch(/^\/pap\/template\/a%2Fb\?/);
    });

    it('puts the remote in the body of a write, next to the template', async () => {
        const body = { name: 'T', odrl: { a: 1 }, placeholders: [] };
        await client.createTemplate(body, REMOTE);
        await client.replaceTemplate('t1', body, REMOTE);
        answer = { status: 204 };
        await client.removeTemplate('t1', REMOTE);
        expect(seen[0]).toMatchObject({
            method: 'POST',
            url: '/pap/template',
            body: { template: body, contractManagement: REMOTE }
        });
        expect(seen[1]).toMatchObject({
            method: 'PUT',
            url: '/pap/template/t1',
            body: { template: body, contractManagement: REMOTE }
        });
        expect(seen[2]).toMatchObject({
            method: 'DELETE',
            url: '/pap/template/t1',
            body: { contractManagement: REMOTE }
        });
    });

    it('reads the mappings at its own PAP, or at the remote asked for in the query', async () => {
        answer = { status: 200, body: { actions: [{ name: 'odrl:read' }] } };
        expect(await client.getMappings()).toEqual({ actions: [{ name: 'odrl:read' }] });
        expect(seen[0]).toMatchObject({ method: 'GET', url: '/pap/mappings' });
        await client.getMappings(REMOTE);
        const remote = new URL(`http://x${seen[1]?.url}`);
        expect(remote.pathname).toBe('/pap/mappings');
        expect(remote.searchParams.get('cmAddress')).toBe(REMOTE.address);
        expect(remote.searchParams.getAll('cmScope')).toEqual(['a', 'b']);
    });

    it('validates with the policy under `validation`, and the remote next to it', async () => {
        answer = { status: 200, body: { allow: false, explanation: ['no'] } };
        const validation = { policy: { a: 1 }, jsonInput: { payload: { b: 2 } } };
        expect(await client.validate(validation)).toEqual({ allow: false, explanation: ['no'] });
        expect(seen[0]).toMatchObject({ method: 'POST', url: '/pap/validate', body: { validation } });
        await client.validate(validation, REMOTE);
        expect(seen[1]?.body).toEqual({ validation, contractManagement: REMOTE });
    });

    it('sends no body to remove at its own PAP', async () => {
        answer = { status: 204 };
        await client.removeTemplate('t1');
        expect(seen[0]?.body).toBeUndefined();
    });

    it('tells the client what is its fault, with the reason', async () => {
        answer = { status: 400, body: { message: 'The PAP cannot translate it' } };
        await expect(client.getTemplate('t1')).rejects.toMatchObject({
            status: 400,
            message: 'The PAP cannot translate it'
        });
        answer = { status: 404, body: { message: 'No such template' } };
        await expect(client.getTemplate('t1')).rejects.toMatchObject({ status: 404 });
    });

    it('answers 502 to what is the contract manager’s, without its message, and 503 when the PAP is off', async () => {
        answer = { status: 500, body: { message: 'stack trace' } };
        await expect(client.getTemplate('t1')).rejects.toMatchObject({
            status: 502,
            message: 'The contract manager answered 500'
        });
        answer = { status: 502, body: { message: 'remote down' } };
        await expect(client.getTemplate('t1')).rejects.toMatchObject({ status: 502 });
        answer = { status: 501, body: { message: 'PAP disabled' } };
        await expect(client.getTemplate('t1')).rejects.toMatchObject({ status: 503 });
    });

    it('answers 502 to something that is not a template', async () => {
        answer = { status: 200, body: { nope: true } };
        await expect(client.getTemplate('t1')).rejects.toMatchObject({ status: 502 });
    });
});

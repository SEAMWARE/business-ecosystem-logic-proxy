import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PORTAL_DIR, PortalFallbackFilter, hasTheme, portalDir, servePortal } from './portal-static';

@Controller('api')
class ApiController {
    @Get()
    read() {
        return { from: 'api' };
    }
}

@Module({ controllers: [ApiController] })
class Root {}

const dir = mkdtempSync(join(tmpdir(), 'portal-'));
const themes = mkdtempSync(join(tmpdir(), 'themes-'));

const writeTheme = (root: string, name: string, content: string): void => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, 'theme.json'), content);
};
let app: NestExpressApplication;
let url: string;

beforeAll(async () => {
    writeFileSync(join(dir, 'index.html'), '<html>portal</html>');
    writeFileSync(join(dir, 'main.js'), 'console.log(1)');
    writeTheme(themes, 'acme', 'of the operator');
    writeTheme(themes, 'dome', 'of the operator');
    writeTheme(join(dir, 'themes'), 'dome', 'of the portal');
    writeTheme(join(dir, 'themes'), 'other', 'of the portal');
    app = await NestFactory.create<NestExpressApplication>(Root, { logger: false });
    app.useGlobalFilters(new PortalFallbackFilter(dir));
    servePortal(app, dir, themes);
    await app.listen(0);
    url = await app.getUrl();
});

afterAll(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(themes, { recursive: true, force: true });
});

const asBrowser = { accept: 'text/html,application/xhtml+xml' };

describe('the portal', () => {
    it('serves its files, and its page at the root', async () => {
        expect(await (await fetch(`${url}/main.js`)).text()).toBe('console.log(1)');
        expect(await (await fetch(`${url}/`)).text()).toBe('<html>portal</html>');
    });

    it('gives its page to a browser that opens a link of the portal, so it resolves the route itself', async () => {
        const res = await fetch(`${url}/dashboard/my-offerings`, { headers: asBrowser });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('<html>portal</html>');
    });

    it('does not give its page to a client of the API, which is told that there is no such route', async () => {
        const res = await fetch(`${url}/dashboard/my-offerings`, { headers: { accept: 'application/json' } });
        expect(res.status).toBe(404);
        expect(await res.text()).toContain('Cannot GET /dashboard/my-offerings');
    });

    it('does not give its page to something that is not a GET', async () => {
        expect((await fetch(`${url}/dashboard`, { method: 'POST', headers: asBrowser })).status).toBe(404);
    });

    it('leaves the routes of the API as they are', async () => {
        expect(await (await fetch(`${url}/api`, { headers: asBrowser })).json()).toEqual({ from: 'api' });
    });
});

describe('the themes', () => {
    const read = async (path: string) => (await fetch(`${url}${path}`)).text();

    it('are those of the operator, and those of the portal for the rest', async () => {
        expect(await read('/themes/acme/theme.json')).toBe('of the operator');
        expect(await read('/themes/dome/theme.json')).toBe('of the operator');
        expect(await read('/themes/other/theme.json')).toBe('of the portal');
    });

    it('answer 404 for a file that is in neither', async () => {
        const res = await fetch(`${url}/themes/acme/i18n/en.json`, { headers: { accept: 'application/json' } });
        expect(res.status).toBe(404);
    });

    it('are known to be there or not by their theme.json, the built-in one needing none', () => {
        for (const name of ['', 'default', 'BAE', 'acme', 'ACME', 'other']) {
            expect(hasTheme(name, themes, dir)).toBe(true);
        }
        expect(hasTheme('missing', themes, dir)).toBe(false);
        expect(hasTheme('acme', '', dir)).toBe(false);
    });
});

describe('where the portal is by default', () => {
    it('is the package of the compiled portal in node_modules, with its page', () => {
        expect(PORTAL_DIR).toContain(join('node_modules', '@seamware', 'bae-frontend'));
        expect(existsSync(join(PORTAL_DIR, 'index.html'))).toBe(true);
    });

    it('is the one that web.staticFiles names when it is set, and a relative one is read from the working directory', () => {
        expect(portalDir('')).toBe(PORTAL_DIR);
        expect(portalDir('/srv/portal')).toBe('/srv/portal');
        expect(portalDir('build/portal')).toBe(join(process.cwd(), 'build', 'portal'));
    });
});

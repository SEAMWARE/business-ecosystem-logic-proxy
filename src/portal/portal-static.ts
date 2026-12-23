import { Catch, NotFoundException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { AppConfigService } from '../config/app-config.service';

const PORTAL_PACKAGE = '@seamware/bae-frontend';

/** Where the compiled portal is: the root of the `@seamware/bae-frontend` package, which is the build of the portal. It is nowhere when the package is not installed. */
const portalPackageDir = (): string | undefined => {
    try {
        return dirname(createRequire(__filename).resolve(`${PORTAL_PACKAGE}/package.json`));
    } catch {
        return undefined;
    }
};

export const PORTAL_DIR: string = portalPackageDir() ?? join(__dirname, '..', '..', 'node_modules', PORTAL_PACKAGE);

/** The directory of the portal: the one that `web.staticFiles` names, or the package when it is empty. */
export const portalDir = (staticFiles = ''): string => (staticFiles === '' ? PORTAL_DIR : resolve(staticFiles));

/** The directory of the portal of an application; one without the configuration (a test) has the package's. */
export const portalDirOf = (app: NestExpressApplication): string => {
    try {
        return portalDir(app.get(AppConfigService, { strict: false }).web.staticFiles);
    } catch {
        return PORTAL_DIR;
    }
};

/** Whether the directory has the page of the portal, which is what is served when it is there. */
export const hasPortal = (dir: string): boolean => existsSync(join(dir, 'index.html'));

const escapeHtml = (text: string): string =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The directory of the themes of the operator, when the configuration names one. */
export const themesDirOf = (app: NestExpressApplication): string => {
    try {
        const { themesDir } = app.get(AppConfigService, { strict: false }).web;
        return themesDir === '' ? '' : resolve(themesDir);
    } catch {
        return '';
    }
};

// The theme that is built into the portal: it has no folder
const BUILT_IN_THEMES = ['', 'default', 'bae'];

/** Whether the portal can read the theme of this name, from the directory of the operator or from the ones it brings. */
export const hasTheme = (name: string, themesDir: string, portal: string): boolean => {
    const theme = name.trim().toLowerCase();
    if (BUILT_IN_THEMES.includes(theme)) {
        return true;
    }
    return [themesDir, join(portal, 'themes')].some((dir) => dir !== '' && existsSync(join(dir, theme, 'theme.json')));
};

/** Serves the files of the portal. It goes after the security headers, so they are on the files too. */
export const servePortal = (
    app: NestExpressApplication,
    dir: string = portalDirOf(app),
    themesDir: string = themesDirOf(app)
): void => {
    // Before the portal, so a theme of the operator is read instead of the one of the same name the portal brings
    if (themesDir !== '') {
        app.useStaticAssets(themesDir, { prefix: '/themes' });
    }
    if (hasPortal(dir)) {
        app.useStaticAssets(dir, { index: ['index.html'] });
    }
};

/**
 * What no route answers. A browser that asks for a page (it accepts HTML) gets the portal, which has the routes of its own and resolves
 * them in the browser, so a link to one of them works when it is opened directly. Anything else is a 404 that says what was asked for.
 */
@Catch(NotFoundException)
export class PortalFallbackFilter implements ExceptionFilter {
    constructor(private readonly dir: string = PORTAL_DIR) {}

    catch(_exception: NotFoundException, host: ArgumentsHost): void {
        const http = host.switchToHttp();
        const req = http.getRequest<Request>();
        const res = http.getResponse<Response>();
        const index = join(this.dir, 'index.html');
        if (req.method === 'GET' && req.accepts(['json', 'html']) === 'html' && existsSync(index)) {
            res.sendFile(index);
            return;
        }
        res.status(404);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'");
        res.end(
            `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot ${escapeHtml(req.method)} ${escapeHtml(req.path)}</pre>\n</body>\n</html>\n`
        );
    }
}

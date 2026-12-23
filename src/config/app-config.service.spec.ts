import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { APP_CONFIG, AppConfigService } from './app-config.service';
import type { AppConfig } from './config.schema';
import { TMFORUM_APIS } from './upstream-names';

const EMPTY_APIS = Object.fromEntries(
    TMFORUM_APIS.map((api) => [api, {}])
) as AppConfig['upstreams']['tmforum']['apis'];

const VALUE: AppConfig = {
    app: { host: '0.0.0.0', port: 8004, shutdownTimeoutMs: 1000, shutdownDelayMs: 0, https: { enabled: false } },
    http: {
        trustedProxies: [],
        keepAliveTimeoutMs: 65000,
        bodyLimit: '2mb',
        uploadLimit: '50mb',
        cors: { origins: ['*'], exposeRedirect: false }
    },
    security: {
        csp: { reportOnly: true },
        hsts: { enabled: true, maxAgeSeconds: 31536000, includeSubDomains: false },
        crossOriginResourcePolicy: 'same-origin',
        csrf: { enabled: true, trustedOrigins: [] }
    },
    logging: { level: 'info', format: 'json', prettyOptions: {} },
    mongo: {
        uri: 'mongodb://localhost/test',
        maxPoolSize: 10,
        serverSelectionTimeoutMs: 5000,
        heartbeatFrequencyMs: 10000,
        retryInitialDelayMs: 1000,
        retryMaxDelayMs: 30000
    },
    auth: {
        propagateToken: true,
        allowLocalEori: false,
        roles: { admin: 'admin', customer: 'Buyer', seller: 'Seller', orgAdmin: 'orgAdmin', certifier: 'certifier' },
        replacedTokenGraceMs: 30000,
        idpTimeoutMs: 10000,
        idp: { provider: 'fiware', oidcEnabled: true, tokenAuthMethod: 'client_secret_basic' },
        profileTtlMs: 7200000,
        refreshMarginSeconds: 5,
        defaultTokenLifetimeSeconds: 1800,
        store: { type: 'memory', memoryMaxEntries: 1000 },
        externalLogin: { enabled: false },
        vc: {
            enabled: false,
            isRedirection: false,
            signAlgorithm: 'ES256',
            requestUri: '/auth/vc/request.jwt',
            verifierQrCodePath: '/api/v1/loginQR',
            verifierTokenPath: '/token',
            verifierJwksPath: '/.well-known/jwks',
            operators: [],
            certIssuers: [],
            rolesFromCredential: false,
            bindPollToSession: true
        },
        session: { maxAgeMs: 86400000, cookieSecure: 'auto', cookieSameSite: 'lax' }
    },
    purchase: { enabled: true, paymentProvider: 'none' },
    quotes: { enabled: true, api: '/quote/quoteManagement' },
    tendering: { enabled: true, devButtonsOpenClose: false },
    party: { editEnabled: true },
    operator: { id: '' },
    dome: { enabled: true },
    blog: { enabled: true },
    sovereigntyAssessment: { enabled: false },
    analytics: {
        enabled: true,
        url: '',
        guestTokenPath: '/api/v1/dome/guest_token/',
        dashboards: [],
        timeoutMs: 10000
    },
    compliance: { enabled: true, serverUrl: '', timeoutMs: 120000, maxFiles: 20, maxFileMb: 20, fileOrigins: [] },
    datasets: { enabled: false },
    apiAccess: { enabled: false },
    credentialTemplates: { enabled: false, defaults: {} },
    policyTemplates: { enabled: false, timeoutMs: 10000 },
    blueprints: { enabled: true },
    software: { enabled: true },
    fileService: {
        enabled: false,
        url: 'http://file-service:8081',
        timeoutMs: 1800000,
        maxSizeMb: 100,
        acceptedTypes: '.csv,.json,text/csv,application/json'
    },
    dsp: { enabled: false },
    launchValidation: { enabled: false, allowUntrustedCertificates: true },
    search: { enabled: false },
    dataSpace: { enabled: false },
    catalogManagement: { enabled: true },
    catalog: {
        offeringSchema: 'https://schemas.example.org/offering.json',
        priceCompSchema: 'https://schemas.example.org/price.json',
        blueprintSchema: 'https://schemas.example.org/blueprint.json',
        deploymentDefinitionSchema: 'https://schemas.example.org/v1/deployment-definition.json',
        schemaAllowList: ['https://schemas.example.org/'],
        partyLocation: 'https://schemas.example.org/party.json',
        defaultCatalogId: '',
        defaultCatalogName: 'default',
        bootstrap: {
            enabled: true,
            retryDelayMs: 5000,
            records: { defaultCatalog: 'default', supportPackageSpec: 'global' }
        },
        systemCategories: [{ key: 'dataset', name: 'Dataset', description: 'Datasets' }]
    },
    limits: {
        orderItems: 50,
        cartItems: 100,
        noteLength: 10000,
        notesPerRequest: 20,
        nameLength: 100,
        descriptionLength: 100000,
        plansPerQuery: 20,
        providersPerQuery: 50,
        providerCacheMs: 300000,
        readAll: { pageSize: 100, maxPages: 100 }
    },
    portal: {
        chatUrl: '',
        knowledgeBaseUrl: '',
        ticketingUrl: '',
        matomoId: '',
        matomoUrl: '',
        googleTagManagerId: '',
        theme: '',
        extra: {}
    },
    stats: { ttlMs: 86400000, retryDelayMs: 600000, providerTtlMs: 60000 },
    web: { staticFiles: '', themesDir: '' },
    health: { mongoPingTimeoutMs: 1000 },
    metrics: {
        enabled: false,
        port: 9464,
        path: '/metrics',
        prefix: '',
        defaultMetrics: true,
        httpDurationBuckets: [0.1, 1],
        upstreamDurationBuckets: [0.1, 1]
    },
    upstreams: {
        timeoutMs: 5000,
        tmforum: { host: 'tmforum', port: 8080, apis: { ...EMPTY_APIS, catalog: { path: '/catalog' } } },
        charging: { host: 'charging', port: 8006 },
        revenue: {},
        search: {}
    }
};

describe('AppConfigService', () => {
    it('exposes each section of the injected configuration', async () => {
        const module = await Test.createTestingModule({
            providers: [{ provide: APP_CONFIG, useValue: VALUE }, AppConfigService]
        }).compile();
        const service = module.get(AppConfigService);

        expect(service.app.port).toBe(8004);
        expect(service.http.bodyLimit).toBe('2mb');
        expect(service.logging.format).toBe('json');
        expect(service.mongo.uri).toBe('mongodb://localhost/test');
        expect(service.upstream('tmforum.catalog')).toEqual({
            baseUrl: 'http://tmforum:8080/catalog',
            timeoutMs: 5000
        });
        expect(service.health.mongoPingTimeoutMs).toBe(1000);
        expect(service.purchase.enabled).toBe(true);
    });
});

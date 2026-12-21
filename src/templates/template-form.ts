import { z } from 'zod';
import type { TemplateRecord } from './template.schema';

export const MAX_NAME = 100;
export const MAX_DESCRIPTION = 500;

const trimmed = z.string().transform((value) => value.trim());

/** The part of what is sent to make or replace a template that every kind has: a kind adds its content to this shape. */
export const templateFormShape = {
    name: trimmed.pipe(z.string().min(1).max(MAX_NAME)),
    description: trimmed
        .pipe(z.string().max(MAX_DESCRIPTION))
        .transform((value) => (value === '' ? undefined : value))
        .optional()
};

/** What a service needs of a form, whatever the kind. */
export interface TemplateForm {
    name: string;
    description?: string | undefined;
}

/** What the list of any kind is asked with. */
export interface TemplateListQuery<SortField extends string = string> {
    sort: { field: SortField; direction: 'asc' | 'desc' };
    offset: number;
    limit: number;
    /** Keeps only the templates whose name has this text, without regard to case. */
    q?: string | undefined;
    /** Only the templates of the platform that are enabled, or those that are not: asked by an administrator (anybody else gets what is enabled). */
    enabled?: boolean | undefined;
    /** Only the caller's own templates, or only the platform's, instead of both (the page of the administrator that manages the platform's asks for these). */
    scope?: 'own' | 'platform' | undefined;
}

/** What a list can be searched by, in every kind that offers it: add it to the filters of the list query. */
export const templateSearchFilter = { q: z.string().trim().max(MAX_NAME).optional() };

/** For the kinds that have templates of the platform: `?enabled=true` or `?enabled=false`. */
export const templateEnabledFilter = {
    enabled: z
        .enum(['true', 'false'])
        .transform((value) => value === 'true')
        .optional()
};

/** For the kinds that have templates of the platform: `?scope=own` or `?scope=platform`, to see only one of the two. */
export const templateScopeFilter = { scope: z.enum(['own', 'platform']).optional() };

/** What the portal is given of any kind: never who owns it. */
export interface TemplateView {
    id: string;
    name: string;
    description?: string;
    version: number;
    createdAt: string;
    updatedAt: string;
}

/** The part of the view that every kind has. */
export const baseViewOf = (kept: TemplateRecord): TemplateView => ({
    id: kept.id,
    name: kept.name,
    // A description that was taken away is kept as the empty text, and says that there is none
    ...(kept.description === undefined || kept.description === '' ? {} : { description: kept.description }),
    version: kept.version,
    createdAt: kept.createdAt,
    updatedAt: kept.updatedAt
});

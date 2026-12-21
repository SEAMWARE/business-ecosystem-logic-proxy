import { z } from 'zod';
import { templateFormShape } from '../templates/template-form';
import type { CmTemplate, CmTemplateBody } from '../contract-manager/contract-manager.client';

/** The policy is kept as it is sent, so it has a size of its own. */
export const MAX_POLICY_CHARS = 100_000;

/**
 * An ODRL policy: a JSON object that is kept as it was sent. That is the one thing asked of it; what a use needs of a policy (a permission, no
 * assignee…) is checked where it is used, because the user decides what is valid for what.
 */
const odrl = z
    .record(z.string(), z.unknown())
    .refine(
        (value) => JSON.stringify(value).length <= MAX_POLICY_CHARS,
        `odrl is too long (at most ${MAX_POLICY_CHARS} characters)`
    );

/** The key of a placeholder, as the PAP's templates write it: what goes between the braces of `{{KEY}}`. */
export const PLACEHOLDER_KEY = /^[A-Z_][A-Z0-9_]*$/;

/** What a placeholder stands for: a scalar value, as the PAP's templates have it. */
export const PLACEHOLDER_TYPES = ['string', 'number', 'boolean', 'xsd:date'] as const;
export type PlaceholderType = (typeof PLACEHOLDER_TYPES)[number];

/** Whether a value can stand for a placeholder of this type: a number that is one, `true` or `false`, a real date as `YYYY-MM-DD`, any text. */
export const fitsType = (type: PlaceholderType, value: string): boolean => {
    switch (type) {
        case 'number':
            return value !== '' && Number.isFinite(Number(value));
        case 'boolean':
            return value === 'true' || value === 'false';
        case 'xsd:date':
            return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
        default:
            return true;
    }
};

/** A value the seller describes so that whoever uses the template is asked for it: the PAP's `TemplatePlaceholder`. */
const placeholder = z
    .object({
        key: z
            .string()
            .trim()
            .regex(PLACEHOLDER_KEY, 'a placeholder key is made of A-Z, 0-9 and _, and does not start with a digit'),
        name: z.string().trim().min(1).max(100),
        description: z
            .string()
            .trim()
            .max(500)
            .optional()
            .transform((text) => text || undefined),
        type: z.enum(PLACEHOLDER_TYPES),
        /** What the value can be: turns the input into a choice. */
        options: z
            .array(z.string().trim().min(1).max(200))
            .max(100)
            .optional()
            .transform((list) => (list?.length ? list : undefined))
    })
    // What a value can be has to be a value of the type: otherwise choosing it would give a policy that says something else
    .superRefine((one, ctx) => {
        (one.options ?? []).forEach((option, index) => {
            if (!fitsType(one.type, option)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['options', index],
                    message: `${option} is not valid as ${one.type}`
                });
            }
        });
    });

export type Placeholder = z.infer<typeof placeholder>;

/** The `{{KEY}}` tokens that are in a text, each once and in the order they appear. What is between the braces is taken as it is written. */
export const tokensOf = (text: string): string[] => [
    ...new Set([...text.matchAll(/\{\{([^{}]*)\}\}/g)].map((token) => token[1] ?? ''))
];

/** What is sent to make or to replace a template: the same, since a template is replaced whole. */
export const policyTemplateForm = z
    .object({
        ...templateFormShape,
        odrl,
        /** Hand-written text with the same tokens, as the PAP has it. Kept if it comes; nothing asks for it or reads it. */
        naturalLanguage: z
            .string()
            .trim()
            .max(1000)
            .optional()
            .transform((text) => text || undefined),
        placeholders: z.array(placeholder).max(50).default([])
    })
    .superRefine((form, ctx) => {
        // A template never reaches a user with an input that does nothing, or with a token left in the policy
        const defined = form.placeholders.map((one) => one.key);
        defined.forEach((key, index) => {
            if (defined.indexOf(key) !== index) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['placeholders', index, 'key'],
                    message: `placeholder ${key} is defined more than once`
                });
            }
        });
        const used = tokensOf(JSON.stringify(form.odrl));
        for (const token of used) {
            if (!PLACEHOLDER_KEY.test(token)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['odrl'],
                    message: `{{${token}}} is not a valid placeholder (use A-Z, 0-9 and _)`
                });
            } else if (!defined.includes(token)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['odrl'],
                    message: `{{${token}}} is in the policy but is not defined as a placeholder`
                });
            }
        }
        defined.forEach((key, index) => {
            if (!used.includes(key)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['placeholders', index, 'key'],
                    message: `placeholder ${key} has no {{${key}}} in the policy`
                });
            }
        });
    });

export type PolicyTemplateForm = z.infer<typeof policyTemplateForm>;

/**
 * `local=true` asks for what this contract manager's own PAP has, not the one of the remote contract management of the organisation: it is
 * for what the marketplace itself serves, like the datasets of a file. The remote is never taken from the request, only dropped.
 */
export const localQuery = z.object({
    local: z
        .enum(['true', 'false'])
        .default('false')
        .transform((value) => value === 'true')
});

/** What the list is asked with: `limit` and `offset`. What else the portal sends (a sort, a search) is ignored: the contract manager has none. */
export const policyTemplateListQuery = localQuery.extend({
    limit: z.coerce.number().int().min(1).max(200).default(20),
    offset: z.coerce.number().int().min(0).default(0)
});
export type PolicyTemplateListQuery = z.infer<typeof policyTemplateListQuery>;

/** What the portal is given: the template as the contract manager has it. Nobody owns it, so `editable` is whether the caller may change it. */
export interface PolicyTemplateView {
    id: string;
    name: string;
    description?: string;
    odrl: Record<string, unknown>;
    naturalLanguage?: string;
    placeholders: Placeholder[];
    editable: boolean;
}

/** What the contract manager is sent of a form. */
export const bodyOf = (form: PolicyTemplateForm): CmTemplateBody => ({
    name: form.name,
    ...(form.description === undefined ? {} : { description: form.description }),
    odrl: form.odrl,
    ...(form.naturalLanguage === undefined ? {} : { naturalLanguage: form.naturalLanguage }),
    placeholders: form.placeholders
});

export const viewOf = (found: CmTemplate, editable: boolean): PolicyTemplateView => ({
    id: found.id,
    name: found.name,
    ...(found.description === undefined || found.description === '' ? {} : { description: found.description }),
    odrl: found.odrl,
    ...(found.naturalLanguage === undefined || found.naturalLanguage === ''
        ? {}
        : { naturalLanguage: found.naturalLanguage }),
    placeholders: found.placeholders as Placeholder[],
    editable
});

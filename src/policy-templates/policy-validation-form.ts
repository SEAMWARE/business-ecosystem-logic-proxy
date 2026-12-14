import { z } from 'zod';
import type { CmValidation } from '../contract-manager/contract-manager.client';

/** What a validation may weigh: the policy and the input are kept as they are sent, so the whole request has a size of its own. */
export const MAX_VALIDATION_CHARS = 200_000;

const object = z.record(z.string(), z.unknown());

/** The HTTP request a policy is evaluated against, as the PAP's `/validate` takes it. */
const testRequest = z.object({
    method: z.enum(['POST', 'PATCH', 'PUT', 'GET', 'DELETE']).optional(),
    host: z.string().max(2000).optional(),
    path: z.string().max(2000).optional(),
    protocol: z.literal('https').optional(),
    body: object.optional(),
    headers: object.optional()
});

/** The payload a policy is evaluated against when there is no HTTP request. */
const jsonInput = z.object({ payload: object, subject: object.optional() });

/**
 * What the editor sends to validate a policy: the PAP's own body, and nothing else is passed on. The policy is a JSON object, and it is
 * evaluated against an HTTP request or a JSON payload, not both.
 */
export const policyValidationForm = z
    .object({
        policy: object,
        testRequest: testRequest.optional(),
        jsonInput: jsonInput.optional(),
        additionalContexts: z.array(object).max(20).optional()
    })
    .refine((form) => form.testRequest === undefined || form.jsonInput === undefined, {
        message: 'Give a testRequest or a jsonInput, not both',
        path: ['jsonInput']
    });

export const validationOf = (form: z.infer<typeof policyValidationForm>): CmValidation => form;

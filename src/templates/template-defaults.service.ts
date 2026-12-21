import { type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { PinoLogger } from 'nestjs-pino';
import { z } from 'zod';
import type { Repository } from '../persistence/repository';
import { SYSTEM_OWNER } from './system-owner';
import type { TemplateForm } from './template-form';
import type { TemplateRecord } from './template.schema';

/** How long the start-up waits for the first try: a store that answers is read before the server listens, one that does not is retried in the background. */
const FIRST_TRY_MS = 1000;
/** The wait between tries while the store does not answer. */
const RETRY_DELAY_MS = 5000;

/** What starts the id of a template that comes from the configuration, so that start-up knows which ones are its own. */
export const DEFAULT_ID_PREFIX = 'default:';

/** The part of an entry that is not the template: `enabled`, which is `true` unless it says otherwise. */
const entryShape = z.object({ enabled: z.boolean().default(true) }).loose();

/**
 * Loads the templates that the platform ships (a `<kind>.defaults` object of the configuration, by key) every time the proxy starts: each
 * one is a template of the platform (`SYSTEM_OWNER`) with the id `default:<key>`, read-only, that every user sees. It is a reconciliation,
 * not an addition:
 * - an entry is made if it is not there, and updated if its content changed (the version goes up then); the administrator's switch of the record
 *   (`enabled`) is kept, so that a restart does not switch on what an administrator switched off;
 * - what the configuration does not have any more (the entry was removed, `enabled: false` or `null`) is deleted, whatever its switch was;
 * - nothing else is touched: a template that an administrator made has a uuid for an id and is never looked at.
 * An entry that is not valid stops the start-up, with the key in the message (a wrong template is the mistake of whoever deploys it). An entry
 * that is `{}` and has nothing under it is ignored, with a warning. A store that does not answer does not: the server starts and the load is
 * tried again until it is done, as the server has to answer `/health/live` while MongoDB is down.
 *
 * A kind extends this and says where its entries are (`configKey`, `entries`), what an entry must look like (`formSchema`), what of a form is
 * stored (`contentOf`) and when a stored template differs from what the entry says (`differs`).
 */
export abstract class TemplateDefaultsService<
    Doc extends TemplateRecord,
    Form extends TemplateForm
> implements OnApplicationBootstrap, OnApplicationShutdown {
    private stopped = false;
    private cancelWait: (() => void) | undefined;

    /** The key of the entries in the configuration, as it is written in the messages: `policyTemplates`. */
    protected abstract readonly configKey: string;
    /** What one is called in the log, in lower case: "predefined policy". */
    protected abstract readonly noun: string;
    protected abstract readonly formSchema: z.ZodType<Form>;

    protected constructor(
        protected readonly kept: Repository<Doc>,
        protected readonly logger: PinoLogger
    ) {}

    /** The `defaults` of the configuration for this kind. */
    protected abstract entries(): Record<string, unknown>
    /** What of a form is stored besides the name and the description (the content and the fields derived from it). */
    protected abstract contentOf(form: Form): Partial<Doc>
    /** Whether what is stored has to be updated to match `content` (name, description and the content of the kind). */
    protected abstract differs(current: Doc, content: Partial<Doc>): boolean

    async onApplicationBootstrap(): Promise<void> {
        const entries = this.entries();
        // What is not valid stops the start-up here, before the store is asked
        this.wantedFrom(entries);
        await Promise.race([this.untilApplied(entries), this.wait(FIRST_TRY_MS)]);
    }

    onApplicationShutdown(): void {
        this.stopped = true;
        this.cancelWait?.();
    }

    private async untilApplied(entries: Record<string, unknown>): Promise<void> {
        for (let attempt = 1; !this.stopped; attempt += 1) {
            try {
                await this.apply(entries);
                return;
            } catch (error) {
                this.logger.warn(
                    { attempt, delayMs: RETRY_DELAY_MS, err: error },
                    `The ${this.noun}s of the configuration could not be loaded, retrying`
                );
                await this.wait(RETRY_DELAY_MS);
            }
        }
    }

    private wait(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            timer.unref();
            this.cancelWait = () => {
                clearTimeout(timer);
                resolve();
            };
        });
    }

    /** Makes what is in the platform's templates match the entries: see the class. */
    async apply(entries: Record<string, unknown>): Promise<void> {
        const wanted = this.wantedFrom(entries);
        const now = new Date().toISOString();
        for (const [key, form] of wanted) {
            await this.upsert(`${DEFAULT_ID_PREFIX}${key}`, form, now);
        }
        await this.removeWhatIsNotWanted(new Set([...wanted.keys()].map((key) => `${DEFAULT_ID_PREFIX}${key}`)));
    }

    /** The entries that are to be there, checked: the ones that are taken away or empty are not in it. */
    private wantedFrom(entries: Record<string, unknown>): Map<string, Form> {
        const wanted = new Map<string, Form>();
        const names = new Map<string, string>();
        for (const [key, entry] of Object.entries(entries)) {
            if (entry === null || entry === undefined) {
                continue;
            }
            const where = `${this.configKey}.defaults.${key}`;
            const head = entryShape.safeParse(entry);
            if (!head.success) {
                throw new Error(`${where} is not valid: ${head.error.issues.map((issue) => issue.message).join('; ')}`);
            }
            const { enabled, ...content } = head.data;
            if (!enabled) {
                continue;
            }
            if (Object.keys(content).length === 0) {
                this.logger.warn(`${where} is empty, so it is ignored`);
                continue;
            }
            const parsed = this.formSchema.safeParse(content);
            if (!parsed.success) {
                const why = parsed.error.issues
                    .map((issue) => `${issue.path.join('.') || 'entry'}: ${issue.message}`)
                    .join('; ');
                throw new Error(`${where} is not valid: ${why}`);
            }
            const taken = names.get(parsed.data.name.toLowerCase());
            if (taken !== undefined) {
                throw new Error(`${where} has the same name as ${taken}: ${parsed.data.name}`);
            }
            names.set(parsed.data.name.toLowerCase(), key);
            wanted.set(key, parsed.data);
        }
        return wanted;
    }

    private async upsert(id: string, form: Form, now: string): Promise<void> {
        const content = {
            name: form.name,
            description: form.description ?? '',
            ...this.contentOf(form)
        } as Partial<Doc>;
        const current = await this.kept.findOne({ ownerId: SYSTEM_OWNER, id } as never);
        if (current === undefined) {
            await this.kept.create({
                id,
                ownerId: SYSTEM_OWNER,
                ...content,
                readOnly: true,
                // The administrator's switch starts on and is not touched afterwards
                enabled: true,
                version: 1,
                createdAt: now,
                updatedAt: now
            } as unknown as Doc);
            this.logger.info(`Loaded the ${this.noun} ${id}`);
            return;
        }
        const readOnly = (current as { readOnly?: boolean }).readOnly;
        if (this.differs(current, content)) {
            await this.kept.updateOne(
                { ownerId: SYSTEM_OWNER, id } as never,
                {
                    ...content,
                    readOnly: true,
                    version: current.version + 1,
                    updatedAt: now
                } as unknown as Partial<Doc>
            );
            this.logger.info(`Updated the ${this.noun} ${id}`);
        } else if (readOnly !== true) {
            await this.kept.updateOne(
                { ownerId: SYSTEM_OWNER, id } as never,
                { readOnly: true } as unknown as Partial<Doc>
            );
        }
    }

    private async removeWhatIsNotWanted(wanted: Set<string>): Promise<void> {
        for (const template of await this.kept.find({ ownerId: SYSTEM_OWNER } as never)) {
            if (template.id.startsWith(DEFAULT_ID_PREFIX) && !wanted.has(template.id)) {
                await this.kept.deleteMany({ ownerId: SYSTEM_OWNER, id: template.id } as never);
                this.logger.info(
                    `Removed the ${this.noun} ${template.id}, which the configuration does not have any more`
                );
            }
        }
    }
}

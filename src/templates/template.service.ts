import { randomUUID } from 'node:crypto';
import { DomainError, ForbiddenError, NotFoundError } from '../common/domain-error';
import type { Page } from '../persistence/page';
import type { Filter, Repository } from '../persistence/repository';
import type { TemplateForm, TemplateListQuery } from './template-form';
import type { TemplateRecord } from './template.schema';

/** Who makes the request: the identity it acts as, and whether it is an administrator of the platform. */
export interface TemplateCaller {
    ownerId: string;
    admin: boolean;
}

/** The caller, or just the identity it acts as (a caller who is not an administrator): what a kind with no platform templates is given. */
export type Acting = string | TemplateCaller;

/** The two fields that only a kind with templates of the platform keeps (the kind declares them in its own schema). */
interface PlatformFlags {
    readOnly?: boolean;
    enabled?: boolean;
}
const flagsOf = (template: object): PlatformFlags => template as PlatformFlags;

const callerOf = (acting: Acting): TemplateCaller =>
    typeof acting === 'string' ? { ownerId: acting, admin: false } : acting;

/** What a view has when the kind has templates of the platform: it is added to what the kind puts in its view. */
export interface PlatformView {
    /** Whose it is: the caller's, or the platform's. */
    scope: 'own' | 'platform';
    /** Whether the caller can change or remove it: their own, or one of the platform that they administer and that is not read-only. */
    editable: boolean;
    /** The ones that come from the configuration: the API does not change or remove them, for anybody. */
    readOnly: boolean;
    /** The administrator's switch: a platform template that is not enabled is not given to anybody else. */
    enabled: boolean;
}
type PlatformKey = keyof PlatformView;

/**
 * What every kind of template does, the same for all: the templates of whoever makes the request. Every read and every write is by the
 * owner, so what somebody else owns is a 404, as if it did not exist; the name is unique among the templates of one owner.
 *
 * A kind says what it holds: how its view is made (`viewOf`), what of a form is stored (`contentOf`: the content and the fields derived
 * from it) and, if the list can be filtered, what to filter by (`filterOf`).
 *
 * A kind can also have templates of the platform (`platformOwner`): the ones that an administrator makes (`createForPlatform`) or that
 * start-up loads, which everybody sees. Then the list is the caller's and the platform's, a platform template is written only by
 * an administrator and, if it is `readOnly`, not at all, and an administrator can switch one off (`enabled`) so that nobody else sees it. A kind
 * that does not pass the owner has none of this and works as it always did.
 */
export abstract class TemplateService<
    Doc extends TemplateRecord,
    Form extends TemplateForm,
    View,
    Query extends TemplateListQuery<keyof Doc & string>
> {
    /**
     * @param noun What one is called in the messages, as a name: "Credential configuration".
     * @param platformOwner The owner of the templates of the platform, when the kind has them.
     */
    protected constructor(
        protected readonly kept: Repository<Doc>,
        private readonly noun: string,
        private readonly platformOwner?: string
    ) {}
    protected abstract viewOf(kept: Doc): Omit<View, PlatformKey>;
    protected abstract contentOf(form: Form): Partial<Doc>;
    protected filterOf(_query: Query): Filter<Doc> {
        return {};
    }
    /** One page of the templates of the owner (and the platform's), in the order asked for, with how many there are in all (of what the filters keep). */
    async list(acting: Acting, query: Query): Promise<Page<View>> {
        const caller = callerOf(acting);
        const page = await this.kept.page(
            {
                ...this.ownerFilter(caller, query.scope),
                ...this.enabledFilter(caller, query.enabled),
                ...this.filterOf(query)
            } as Filter<Doc>,
            {
                sort: query.sort,
                offset: query.offset,
                limit: query.limit,
                ...(query.q ? { contains: { field: 'name' as keyof Doc & string, text: query.q } } : {})
            }
        );
        return page.map((item) => this.present(item, caller));
    }
    async get(acting: Acting, id: string): Promise<View> {
        const caller = callerOf(acting);
        return this.present(await this.visible(caller, id), caller);
    }
    async create(acting: Acting, form: Form): Promise<View> {
        const caller = callerOf(acting);
        return this.make(caller, caller.ownerId, form);
    }
    /** Makes a template of the platform: only an administrator, and only in a kind that has them. */
    async createForPlatform(acting: Acting, form: Form): Promise<View> {
        const caller = callerOf(acting);
        if (this.platformOwner === undefined) {
            throw new NotFoundError(`${this.noun} not found`);
        }
        if (!caller.admin) {
            throw new ForbiddenError(`Only an administrator can make a ${this.noun.toLowerCase()} of the platform`);
        }
        return this.make(caller, this.platformOwner, form);
    }
    private async make(caller: TemplateCaller, ownerId: string, form: Form): Promise<View> {
        await this.assertNameFree(ownerId, form.name);
        const now = new Date().toISOString();
        return this.present(
            await this.kept.create({
                id: randomUUID(),
                ownerId,
                name: form.name,
                ...(form.description === undefined ? {} : { description: form.description }),
                ...this.contentOf(form),
                // Stored from the start, so that the list can ask for what is enabled with a plain filter
                ...(this.platformOwner === undefined ? {} : { readOnly: false, enabled: true }),
                version: 1,
                createdAt: now,
                updatedAt: now
            } as unknown as Doc),
            caller
        );
    }
    /** Replaces what the template has, whole, and goes up a version. */
    async replace(acting: Acting, id: string, form: Form): Promise<View> {
        const caller = callerOf(acting);
        const current = await this.writable(caller, id);
        await this.assertNameFree(current.ownerId, form.name, id);
        await this.kept.updateOne(
            { ownerId: current.ownerId, id } as Filter<Doc>,
            {
                name: form.name,
                // An unset field is not removed by a merge, so a description that is left out is kept as the empty text
                description: form.description ?? '',
                ...this.contentOf(form),
                version: current.version + 1,
                updatedAt: new Date().toISOString()
            } as unknown as Partial<Doc>
        );
        return this.get(caller, id);
    }
    async remove(acting: Acting, id: string): Promise<void> {
        const current = await this.writable(callerOf(acting), id);
        await this.kept.deleteMany({ ownerId: current.ownerId, id } as Filter<Doc>);
    }
    /**
     * Switches a template of the platform on or off for everybody. It is not a change of what it holds, so it is allowed on a `readOnly` one
     * and does not go up the version. Only an administrator, and only a template of the platform: the ones of a user are always enabled.
     */
    async setEnabled(acting: Acting, id: string, enabled: boolean): Promise<View> {
        const caller = callerOf(acting);
        if (!caller.admin) {
            throw new ForbiddenError(`Only an administrator can switch a ${this.noun.toLowerCase()} on or off`);
        }
        const current = await this.visible(caller, id);
        if (!this.isPlatform(current)) {
            throw new DomainError(`Only a ${this.noun.toLowerCase()} of the platform can be switched on or off`, 400);
        }
        await this.kept.updateOne(
            { ownerId: current.ownerId, id } as Filter<Doc>,
            { enabled } as unknown as Partial<Doc>
        );
        return this.get(caller, id);
    }
    private isPlatform(template: Doc): boolean {
        return this.platformOwner !== undefined && template.ownerId === this.platformOwner;
    }
    /** The owners whose templates the caller sees: theirs, and the platform's when the kind has them (a list can ask for only one of the two). */
    private ownerFilter(caller: TemplateCaller, scope?: 'own' | 'platform'): Record<string, unknown> {
        if (this.platformOwner === undefined || scope === 'own') {
            return { ownerId: caller.ownerId };
        }
        return { ownerId: scope === 'platform' ? this.platformOwner : [caller.ownerId, this.platformOwner] };
    }
    /** Only what is enabled, for everybody but an administrator, who sees it all unless they ask (the pickers do). Their own are always enabled. */
    private enabledFilter(caller: TemplateCaller, enabled?: boolean): Record<string, unknown> {
        if (this.platformOwner === undefined) {
            return {};
        }
        if (!caller.admin) {
            return { enabled: true };
        }
        return enabled === undefined ? {} : { enabled };
    }
    /** What a kind reads across the templates the caller sees (for a query of its own, such as the kinds it has): their owners, and what is enabled for them. */
    protected visibleFilter(acting: Acting): Record<string, unknown> {
        const caller = callerOf(acting);
        return { ...this.ownerFilter(caller), ...this.enabledFilter(caller) };
    }
    /** What the caller can see by its id: theirs, and the platform's that is enabled (an administrator sees it all). Anything else is a 404. */
    private async visible(caller: TemplateCaller, id: string): Promise<Doc> {
        const found = await this.kept.findOne({ ...this.ownerFilter(caller), id } as Filter<Doc>);
        const hidden =
            found !== undefined && this.isPlatform(found) && flagsOf(found).enabled === false && !caller.admin;
        if (found === undefined || hidden) {
            throw new NotFoundError(`${this.noun} not found`);
        }
        return found;
    }
    /** What the caller can change or remove: theirs, or one of the platform that an administrator may touch and that is not read-only. */
    private async writable(caller: TemplateCaller, id: string): Promise<Doc> {
        const found = await this.visible(caller, id);
        if (!this.isPlatform(found)) {
            return found;
        }
        if (!caller.admin) {
            throw new ForbiddenError(`Only an administrator can change a ${this.noun.toLowerCase()} of the platform`);
        }
        if (flagsOf(found).readOnly === true) {
            throw new ForbiddenError(`This ${this.noun.toLowerCase()} is read-only`);
        }
        return found;
    }
    /** The view of the kind, with what a kind that has templates of the platform adds to it. */
    private present(kept: Doc, caller: TemplateCaller): View {
        const view = this.viewOf(kept);
        if (this.platformOwner === undefined) {
            return view as View;
        }
        const platform = this.isPlatform(kept);
        const extra: PlatformView = {
            scope: platform ? 'platform' : 'own',
            editable: platform ? caller.admin && flagsOf(kept).readOnly !== true : true,
            readOnly: flagsOf(kept).readOnly === true,
            enabled: flagsOf(kept).enabled !== false
        };
        return { ...view, ...extra } as unknown as View;
    }
    private async assertNameFree(ownerId: string, name: string, exceptId?: string): Promise<void> {
        const lower = name.toLowerCase();
        const taken = (await this.kept.find({ ownerId } as Filter<Doc>)).some(
            (other) => other.id !== exceptId && other.name.toLowerCase() === lower
        );
        if (taken) {
            throw new DomainError(`There is already a ${this.noun.toLowerCase()} with that name`, 409);
        }
    }
}

import { Injectable, Logger } from '@nestjs/common';

type Hook = (id: string) => Promise<void>;

/**
 * What other parts of the marketplace do once a draft of the catalog is deleted, which the catalog does not know of: they ask to be called
 * for a collection and the catalog calls them with the id. What they do is not for the client, since the delete was made, so a failure is
 * only logged.
 */
@Injectable()
export class DiscardHooks {
    private readonly logger = new Logger(DiscardHooks.name);
    private readonly hooks = new Map<string, Hook[]>();

    on(collection: string, hook: Hook): void {
        this.hooks.set(collection, [...(this.hooks.get(collection) ?? []), hook]);
    }

    async run(collection: string, id: string): Promise<void> {
        for (const hook of this.hooks.get(collection) ?? []) {
            try {
                await hook(id);
            } catch (error) {
                this.logger.warn({ collection, id, err: error }, 'A step that follows the delete of a draft failed');
            }
        }
    }
}

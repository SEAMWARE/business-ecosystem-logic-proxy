import { Store, type SessionData } from 'express-session';
import type { AuthStore } from '../store/auth-store';

const PREFIX = 'session:';

/**
 * The sessions of `express-session`, kept in the same store as the rest of the authentication so that every instance sees
 * them. A session holds only what the login put there: a reference to the token and the OAuth2 states still pending, never
 * the profile.
 */
export class AuthSessionStore extends Store {
    constructor(
        private readonly store: AuthStore,
        private readonly defaultTtlMs: number,
        private readonly now: () => number = Date.now
    ) {
        super();
    }

    get(sid: string, callback: (err: unknown, session?: SessionData | null) => void): void {
        this.store.get(PREFIX + sid).then(
            (value) => callback(null, (value as SessionData | undefined) ?? null),
            (err: unknown) => callback(err)
        );
    }

    set(sid: string, session: SessionData, callback?: (err?: unknown) => void): void {
        this.store.set(PREFIX + sid, session, this.ttlOf(session)).then(
            () => callback?.(),
            (err: unknown) => callback?.(err)
        );
    }

    destroy(sid: string, callback?: (err?: unknown) => void): void {
        this.store.delete(PREFIX + sid).then(
            () => callback?.(),
            (err: unknown) => callback?.(err)
        );
    }

    /**
     * A session that is read stays as long as the cookie says, so a user in use is not logged out. Only the time is moved:
     * the data this request read may be older than what another request has saved since, and writing it back would undo that.
     */
    touch(sid: string, session: SessionData, callback?: (err?: unknown) => void): void {
        this.store.renew(PREFIX + sid, this.ttlOf(session)).then(
            () => callback?.(),
            (err: unknown) => callback?.(err)
        );
    }

    private ttlOf(session: SessionData): number {
        // Deprecated only for setting it: reading it is how a store learns when the cookie ends
        // oxlint-disable-next-line typescript/no-deprecated
        const expires = session.cookie?.expires;
        if (expires === undefined || expires === null) {
            return this.defaultTtlMs;
        }
        const left = new Date(expires).getTime() - this.now();
        return left > 0 ? left : 1;
    }
}

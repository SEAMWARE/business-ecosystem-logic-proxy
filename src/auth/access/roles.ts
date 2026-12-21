/** Anything that carries roles: the user that authentication leaves in a request, or an organisation of their profile. */
export type RoleList = readonly { name: string }[] | undefined;

/** Two names of a role are the same role whatever their case, since the identity providers do not agree on it. */
export const sameRole = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Whether the roles have the role, by its name. The single place that says how roles are compared. */
export const hasRole = (roles: RoleList, role: string): boolean =>
    (roles ?? []).some((candidate) => sameRole(candidate.name, role));

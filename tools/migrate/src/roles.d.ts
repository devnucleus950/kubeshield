export declare const SERVICE_ROLES: readonly [{
    readonly role: 'ks_correlator';
    readonly env: 'CORRELATOR_DATABASE_URL';
}, {
    readonly role: 'ks_api';
    readonly env: 'API_DATABASE_URL';
}];
export declare class RoleUrlError extends Error {
}
/** The password from a role's URL, checked: right user name, a generated-looking password. */
export declare function rolePassword(role: string, envName: string, url: string): string;
/** Returns the roles whose password was set. Roles whose URL is not configured are skipped. */
export declare function syncRolePasswords(adminUrl: string, env?: Record<string, string | undefined>): Promise<string[]>;

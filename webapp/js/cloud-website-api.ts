import { getSessionTokenFromCookie } from './state-manager';

export function getCloudRequestHeaders(
    extraHeaders: Record<string, string> = {}
): Record<string, string> {
    const headers = { ...extraHeaders };
    const sessionToken =
        typeof window.authManager?.getSessionToken === 'function'
            ? window.authManager.getSessionToken()
            : getSessionTokenFromCookie();
    if (sessionToken) {
        headers.Authorization = `Bearer ${sessionToken}`;
    }
    return headers;
}

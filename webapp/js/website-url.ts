const LOCAL_WEBSITE_OVERRIDE_PATTERN =
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/;

export function resolveWebsiteURL(hostname?: string): string {
    const effectiveHostname = hostname ?? window.location.hostname;

    if (
        effectiveHostname === 'localhost' ||
        effectiveHostname === '127.0.0.1'
    ) {
        const override =
            typeof window !== 'undefined'
                ? (
                      window as Window & {
                          __COUNTERPUNCH_LOCAL_WEBSITE_URL__?: unknown;
                      }
                  ).__COUNTERPUNCH_LOCAL_WEBSITE_URL__
                : undefined;
        if (
            typeof override === 'string' &&
            LOCAL_WEBSITE_OVERRIDE_PATTERN.test(override)
        ) {
            return override;
        }
        return 'https://localhost:8788';
    }

    if (effectiveHostname === 'preview.editor.counterpunch.space') {
        return 'https://preview.counterpunch.space';
    }

    if (effectiveHostname === 'staging.editor.counterpunch.space') {
        return 'https://staging.counterpunch.space';
    }

    return 'https://counterpunch.space';
}

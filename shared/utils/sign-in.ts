/** Names only the sign-in providers that are configured. */
export function signInProviderNames(providers?: {google: boolean; microsoft: boolean} | null): string {
    return [providers?.google && "Google", providers?.microsoft && "Microsoft"].filter(Boolean).join(" or ")
}

/** Admin sign-in health: OK when at least one OAuth provider is configured, an error when none is. */
export function adminSignInHealth(providers?: {google: boolean; microsoft: boolean} | null): {ok: boolean; level: "ok" | "err"; hint: string} {
    const configured = [providers?.google && "Google", providers?.microsoft && "Microsoft"].filter(Boolean).join(" and ")
    if (configured) return {ok: true, level: "ok", hint: `Configured via ${configured}.`}
    return {
        ok: false,
        level: "err",
        hint: "No OAuth sign-in provider is configured. Set RAG_oauth_google_clientId / RAG_oauth_google_clientSecret or RAG_oauth_microsoft_clientId / RAG_oauth_microsoft_clientSecret."
    }
}

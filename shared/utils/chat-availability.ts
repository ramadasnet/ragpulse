export const CHAT_DISABLED_CODE = "CHAT_DISABLED"

/** Whether a failed chat request should recheck the project's public configuration. */
export function chatAvailabilityError(status?: number, body?: {data?: {code?: string}}): "disabled" | "missing" | undefined {
    if (status === 403 && body?.data?.code === CHAT_DISABLED_CODE) return "disabled"
    if (status === 404) return "missing"
}

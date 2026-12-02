// Supported target languages for AI auto-translation in chat sessions.

export interface ChatLanguage {
    code: string
    name: string
    nativeName: string
}

export const CHAT_LANGUAGES = [
    {code: "en", name: "English", nativeName: "English"},
    {code: "es", name: "Spanish", nativeName: "Español"},
    {code: "pt", name: "Portuguese", nativeName: "Português"},
    {code: "fr", name: "French", nativeName: "Français"},
    {code: "de", name: "German", nativeName: "Deutsch"},
    {code: "it", name: "Italian", nativeName: "Italiano"},
    {code: "nl", name: "Dutch", nativeName: "Nederlands"},
    {code: "pl", name: "Polish", nativeName: "Polski"},
    {code: "ru", name: "Russian", nativeName: "Русский"},
    {code: "uk", name: "Ukrainian", nativeName: "Українська"},
    {code: "tr", name: "Turkish", nativeName: "Türkçe"},
    {code: "ar", name: "Arabic", nativeName: "العربية"},
    {code: "he", name: "Hebrew", nativeName: "עברית"},
    {code: "hi", name: "Hindi", nativeName: "हिन्दी"},
    {code: "zh", name: "Chinese", nativeName: "中文"},
    {code: "ja", name: "Japanese", nativeName: "日本語"},
    {code: "ko", name: "Korean", nativeName: "한국어"},
    {code: "vi", name: "Vietnamese", nativeName: "Tiếng Việt"},
    {code: "th", name: "Thai", nativeName: "ไทย"},
    {code: "id", name: "Indonesian", nativeName: "Bahasa Indonesia"},
    {code: "sv", name: "Swedish", nativeName: "Svenska"},
    {code: "da", name: "Danish", nativeName: "Dansk"},
    {code: "no", name: "Norwegian", nativeName: "Norsk"},
    {code: "fi", name: "Finnish", nativeName: "Suomi"},
    {code: "cs", name: "Czech", nativeName: "Čeština"},
    {code: "el", name: "Greek", nativeName: "Ελληνικά"},
    {code: "ro", name: "Romanian", nativeName: "Română"},
    {code: "hu", name: "Hungarian", nativeName: "Magyar"}
] as const satisfies readonly ChatLanguage[]

export type ChatLanguageCode = (typeof CHAT_LANGUAGES)[number]["code"]

export const CHAT_LANGUAGE_CODES = CHAT_LANGUAGES.map((l) => l.code) as [ChatLanguageCode, ...ChatLanguageCode[]]

const byCode = new Map<string, ChatLanguage>(CHAT_LANGUAGES.map((l) => [l.code, l]))

/** Whether a string is a supported auto-translation language code. */
export function isValidLanguageCode(code: string | null | undefined): code is ChatLanguageCode {
    return !!code && byCode.has(code)
}

/** English name of a language code (for AI prompts and admin labels). */
export function languageName(code: string | null | undefined): string {
    if (!code) return ""
    return byCode.get(code)?.name ?? code
}

/** Display label showing native name and English name when they differ. */
export function languageLabel(code: string | null | undefined): string {
    if (!code) return ""
    const lang = byCode.get(code)
    if (!lang) return code
    return lang.nativeName === lang.name ? lang.name : `${lang.nativeName} (${lang.name})`
}

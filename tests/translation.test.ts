import {afterEach, describe, expect, mock, test} from "bun:test"
import type {ChatMessage, ChatSession, Project} from "../shared/types"
import {ADMIN_REPLY_EMAIL_MAX_COOLDOWN_HOURS, DEFAULT_RATE_LIMIT, MAX_RATE_LIMIT} from "../shared/types"
import {CHAT_LANGUAGE_CODES, CHAT_LANGUAGES, isValidLanguageCode, languageLabel, languageName} from "../shared/utils/languages"

mock.module("#shared/types", () => import("../shared/types/index.ts"))
mock.module("#shared/utils/ai-providers", () => import("../shared/utils/ai-providers.ts"))
mock.module("#shared/utils/instructions", () => import("../shared/utils/instructions.ts"))
mock.module("#shared/utils/uploads", () => import("../shared/utils/uploads.ts"))
mock.module("#shared/utils/webhook", () => import("../shared/utils/webhook.ts"))

const {CHAT_MAX_MESSAGE_CHARS, publicChatConfig, publicChatMessage, publicChatSession} = await import("../server/utils/chat-public")
const {buildProject, buildProjectUpdate, projectUpdateSchema} = await import("../server/utils/projects")
const {settingsPatchSchema} = await import("../server/utils/settings")
const {detectAndActivateSessionLanguage, detectLanguage, MAX_LANGUAGE_DETECT_ATTEMPTS, parseDetectedLanguage, resolveAutoTranslate, sessionVisitorTargetLanguage, translateMessageForTarget, translateMessageInBackground, translateText} =
    await import("../server/utils/translation")

const globals = ["newId", "allowedHostPatterns", "hasAiProvider", "getAppSettings", "chatCompletion", "useCollections", "searchKnowledge", "streamChatCompletion"] as const
const savedGlobals = new Map(globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))

test("validates the admin reply cooldown and optional project chat URL", () => {
    expect(settingsPatchSchema.parse({adminReplyEmailCooldownHours: 6})).toEqual({adminReplyEmailCooldownHours: 6})
    expect(settingsPatchSchema.safeParse({adminReplyEmailCooldownHours: 0}).success).toBe(false)
    expect(settingsPatchSchema.safeParse({adminReplyEmailCooldownHours: ADMIN_REPLY_EMAIL_MAX_COOLDOWN_HOURS}).success).toBe(true)
    expect(settingsPatchSchema.safeParse({adminReplyEmailCooldownHours: ADMIN_REPLY_EMAIL_MAX_COOLDOWN_HOURS + 1}).success).toBe(false)
    expect(projectUpdateSchema.safeParse({chatUrl: "javascript:alert(1)"}).success).toBe(false)
    const project = {_id: "chat"} as Project
    const url = "https://example.test/support"
    expect(buildProjectUpdate(project, projectUpdateSchema.parse({chatUrl: ` ${url} `})).$set.chatUrl).toBe(url)
    expect(buildProjectUpdate(project, projectUpdateSchema.parse({chatUrl: ""})).$unset.chatUrl).toBe("")
})

test("project agentIcon validates, sets, resets and drives the public chat icon", () => {
    Object.assign(globalThis, {allowedHostPatterns: () => []})
    const project = {_id: "p1", updatedAt: new Date()} as Project
    const uri = "data:image/png;base64,AAAA"
    expect(buildProjectUpdate(project, projectUpdateSchema.parse({agentIcon: uri})).$set.agentIcon).toBe(uri)
    expect(buildProjectUpdate(project, projectUpdateSchema.parse({agentIcon: ""})).$unset.agentIcon).toBe("")
    expect(projectUpdateSchema.safeParse({agentIcon: "nope"}).success).toBe(false)
    expect(publicChatConfig(project, {defaultRateLimit: 0}).icon).toBeUndefined()
    expect(publicChatConfig({...project, icon: uri}, {defaultRateLimit: 0}).icon).toBeDefined()
    const agentOnly = publicChatConfig({...project, agentIcon: uri}, {defaultRateLimit: 0}).icon
    expect(agentOnly).toBe(`/api/chat/p1/icon?v=${project.updatedAt.getTime()}`)
})

test("only admins can change the email Chat URL", async () => {
    const project = {_id: "project", chatUrl: "https://example.test/support"} as Project
    let role = "assistant"
    let patch = {chatUrl: "https://other.test/support"}
    const overrides = {
        defineEventHandler: (handler: unknown) => handler,
        requireProjectAccess: async () => ({user: {role}, project}),
        readZodBody: async () => patch,
        projectUpdateSchema,
        buildProjectUpdate,
        createError: ({statusCode}: {statusCode: number}) => Object.assign(new Error(), {statusCode}),
        invalidateChatProject: () => {},
        projectPermissions: () => [],
        useCollections: async () => ({projects: {findOneAndUpdate: async (_: unknown, update: {$set: Partial<Project>}) => ({...project, ...update.$set})}})
    }
    const original = Object.keys(overrides).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
    try {
        Object.assign(globalThis, overrides)
        const {default: updateProject} = await import("../server/api/projects/[id]/index.patch")
        const update = () => updateProject({} as Parameters<typeof updateProject>[0])
        await expect(update()).rejects.toMatchObject({statusCode: 403})
        patch = {chatUrl: project.chatUrl!}
        expect((await update()).chatUrl).toBe(project.chatUrl!)
        role = "admin"
        patch = {chatUrl: "https://other.test/support"}
        expect((await update()).chatUrl).toBe(patch.chatUrl)
    } finally {
        for (const [name, descriptor] of original) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor)
            else delete (globalThis as any)[name]
        }
    }
})

afterEach(() => {
    for (const name of globals) {
        const descriptor = savedGlobals.get(name)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
    }
})

test("direct escalations translate the recorded question without changing the visitor message", async () => {
    const session = {_id: "s1", limitReached: true}
    let question: string | undefined
    let translated: string | null = "How do I reset my password?"
    let enabled = true
    const text = "Come reimposto la password?"
    const overrides = {
        defineEventHandler: (handler: unknown) => handler,
        CHAT_MAX_MESSAGE_CHARS,
        requireChatProject: async () => ({_id: "p1"}),
        requireChatSession: async () => session,
        enforceRateLimit: () => {},
        readLimitedJson: async () => ({question: text}),
        useCollections: async () => ({sessions: {updateOne: async () => {}}, messages: {insertOne: async () => {}}}),
        resolveAutoTranslate: async () => ({enabled, defaultLanguage: "en"}),
        detectAndActivateSessionLanguage: async () => {},
        translateText: async ({text, targetLanguage}: {text: string; targetLanguage: string}) => {
            expect(text).toBe("Come reimposto la password?")
            expect(targetLanguage).toBe("en")
            return translated
        },
        createQuestion: async (params: {question: string}) => {
            question = params.question
            return {_id: "q1"}
        },
        publicChatMessage: (message: ChatMessage) => message,
        publicChatSession: () => session,
        newId: () => "m1"
    }
    const original = Object.keys(overrides).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
    try {
        Object.assign(globalThis, overrides)
        const {default: escalate} = await import("../server/api/chat/[projectId]/sessions/[sid]/escalate.post")
        const post = () => escalate({} as Parameters<typeof escalate>[0])
        expect((await post()).message?.content).toBe(text)
        expect(question).toBe(translated)
        translated = null
        await post()
        expect(question).toBe(text)
        enabled = false
        translated = "This must not be used"
        await post()
        expect(question).toBe(text)
    } finally {
        for (const [name, descriptor] of original) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor)
            else delete (globalThis as any)[name]
        }
    }
})

describe("shared/utils/languages", () => {
    test("validates known codes and rejects unknown or empty values", () => {
        expect(CHAT_LANGUAGES.length).toBeGreaterThan(10)
        expect(CHAT_LANGUAGE_CODES.includes("en")).toBe(true)
        expect(CHAT_LANGUAGE_CODES.includes("pt")).toBe(true)
        expect(isValidLanguageCode("es")).toBe(true)
        expect(isValidLanguageCode("ja")).toBe(true)
        expect(isValidLanguageCode("")).toBe(false)
        expect(isValidLanguageCode("xx")).toBe(false)
        expect(isValidLanguageCode(undefined)).toBe(false)
    })

    test("formats language names and labels", () => {
        expect(languageName("pt")).toBe("Portuguese")
        expect(languageLabel("en")).toBe("English")
        expect(languageLabel("pt")).toBe("Português (Portuguese)")
        expect(languageLabel("ja")).toBe("日本語 (Japanese)")
        expect(languageLabel("")).toBe("")
    })
})

describe("project & global settings schemas", () => {
    test("new project limits inherit the global setting and can be overridden or reset", () => {
        Object.assign(globalThis, {newId: () => "proj-1", allowedHostPatterns: () => []})
        const project = buildProject({title: "Docs", website: "https://example.com"})
        expect(project.rateLimit).toBeUndefined()
        expect(publicChatConfig(project, {defaultRateLimit: DEFAULT_RATE_LIMIT}).rateLimit).toBe(20)
        expect(publicChatConfig(project, {defaultRateLimit: 35}).rateLimit).toBe(35)
        expect(publicChatConfig(project, {defaultRateLimit: 0}).rateLimit).toBe(0)

        const {$set} = buildProjectUpdate(project, projectUpdateSchema.parse({rateLimit: 0}))
        const overridden = {...project, ...$set}
        expect(publicChatConfig(overridden, {defaultRateLimit: 35}).rateLimit).toBe(0)
        expect(publicChatConfig({...project, rateLimit: 20}, {defaultRateLimit: 35}).rateLimit).toBe(20)

        const {$unset} = buildProjectUpdate(overridden, projectUpdateSchema.parse({rateLimit: null}))
        expect($unset).toEqual({rateLimit: ""})
    })

    test("global and project limits accept only whole numbers between zero and the maximum", () => {
        expect(settingsPatchSchema.parse({defaultRateLimit: 0})).toEqual({defaultRateLimit: 0})
        expect(settingsPatchSchema.parse({defaultRateLimit: MAX_RATE_LIMIT})).toEqual({defaultRateLimit: MAX_RATE_LIMIT})
        expect(settingsPatchSchema.safeParse({defaultRateLimit: null}).success).toBe(false)
        for (const rateLimit of [-1, 1.5, MAX_RATE_LIMIT + 1]) {
            expect(settingsPatchSchema.safeParse({defaultRateLimit: rateLimit}).success).toBe(false)
            expect(projectUpdateSchema.safeParse({rateLimit}).success).toBe(false)
        }
    })

    test("project leaves autoTranslate and defaultLanguage unset (inherit global) and allows overriding or clearing them", () => {
        Object.assign(globalThis, {newId: () => "proj-1"})
        const project = buildProject({title: "Docs", website: "https://example.com"})
        expect(project.autoTranslate).toBeUndefined()
        expect(project.defaultLanguage).toBeUndefined()

        const parsedOn = projectUpdateSchema.parse({autoTranslate: true, defaultLanguage: "pt"})
        expect(parsedOn.autoTranslate).toBe(true)
        expect(parsedOn.defaultLanguage).toBe("pt")
        const updateOn = buildProjectUpdate(project, parsedOn)
        expect(updateOn.$set.autoTranslate).toBe(true)
        expect(updateOn.$set.defaultLanguage).toBe("pt")

        const parsedClear = projectUpdateSchema.parse({autoTranslate: null, defaultLanguage: ""})
        const updateClear = buildProjectUpdate({...project, autoTranslate: true, defaultLanguage: "pt"}, parsedClear)
        expect(updateClear.$unset?.autoTranslate).toBe("")
        expect(updateClear.$unset?.defaultLanguage).toBe("")
    })

    test("settingsPatchSchema accepts autoTranslate, defaultLanguage, and translationModel", () => {
        expect(settingsPatchSchema.parse({autoTranslate: true, defaultLanguage: "es", translationModel: "openai/gpt-4o-mini"})).toEqual({
            autoTranslate: true,
            defaultLanguage: "es",
            translationModel: "openai/gpt-4o-mini"
        })
        expect(settingsPatchSchema.parse({autoTranslate: false, translationModel: ""})).toEqual({autoTranslate: false, translationModel: ""})
        expect(() => settingsPatchSchema.parse({defaultLanguage: "xx"})).toThrow()
    })
})

describe("public chat serialization", () => {
    const project: Project = {
        _id: "p1",
        title: "Acme",
        website: "https://acme.test",
        systemInstructions: "",
        model: "",
        temperature: 0.3,
        rateLimit: 20,
        allowedDomains: [],
        refreshIntervalHours: 168,
        showCodeSources: true,
        autoTranslate: true,
        theme: {mode: "dark", accent: "#7c5cff", accent2: "#22d3ee", highlight: "#f5c451", botName: "Acme", welcomeMessage: "Hi", placeholder: "Ask", position: "right", style: "classic", showPoweredBy: true},
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date()
    }
    const session: ChatSession = {
        _id: "s1",
        projectId: project._id,
        visitorName: "Ana",
        tokenHash: "h",
        userMessageCount: 1,
        messageCount: 2,
        unansweredCount: 0,
        limitReached: false,
        visitorLanguage: "pt",
        adminLanguage: "en",
        createdAt: new Date(),
        lastMessageAt: new Date()
    }

    test("does not expose autoTranslate toggle to visitors in publicChatConfig", () => {
        Object.assign(globalThis, {allowedHostPatterns: () => []})
        expect("autoTranslate" in publicChatConfig(project, {defaultRateLimit: DEFAULT_RATE_LIMIT})).toBe(false)
        expect(publicChatSession(session, project).visitorLanguage).toBe("pt")
    })

    test("attaches saved reverse-translation to agent/assistant messages when autoTranslate is effective and visitorLanguage is set", () => {
        const agentMsg: ChatMessage = {
            _id: "m1",
            projectId: project._id,
            sessionId: session._id,
            role: "agent",
            content: "Hello!",
            translations: {pt: "Olá!", es: "¡Hola!"},
            createdAt: new Date()
        }
        const userMsg: ChatMessage = {...agentMsg, _id: "m2", role: "user"}

        expect(publicChatMessage(agentMsg, project, undefined, "pt", true).translation).toBe("Olá!")
        expect(publicChatMessage(agentMsg, project, undefined, "es", true).translation).toBe("¡Hola!")
        expect(publicChatMessage(agentMsg, {...project, autoTranslate: undefined}, undefined, "pt", true).translation).toBe("Olá!")
        expect(publicChatMessage(agentMsg, project, undefined, "pt", false).translation).toBeUndefined()
        expect(publicChatMessage(agentMsg, project, undefined, "fr", true).translation).toBeUndefined()
        expect(publicChatMessage(agentMsg, project, undefined, undefined, true).translation).toBeUndefined()
        expect(publicChatMessage(userMsg, project, undefined, "pt", true).translation).toBeUndefined()
    })
})

describe("server/utils/translation", () => {
    const project: Pick<Project, "_id" | "model" | "autoTranslate" | "defaultLanguage"> = {_id: "p1", model: "openai/gpt-4o-mini", autoTranslate: true}

    test("resolveAutoTranslate inherits from global settings and lets project override on/off and defaultLanguage", async () => {
        Object.assign(globalThis, {getAppSettings: async () => ({autoTranslate: false, defaultLanguage: "en"})})
        expect(await resolveAutoTranslate({})).toEqual({enabled: false, defaultLanguage: "en"})
        expect(await resolveAutoTranslate({autoTranslate: true})).toEqual({enabled: true, defaultLanguage: "en"})
        expect(await resolveAutoTranslate({autoTranslate: true, defaultLanguage: "pt"})).toEqual({enabled: true, defaultLanguage: "pt"})

        Object.assign(globalThis, {getAppSettings: async () => ({autoTranslate: true, defaultLanguage: "es"})})
        expect(await resolveAutoTranslate({})).toEqual({enabled: true, defaultLanguage: "es"})
        expect(await resolveAutoTranslate({autoTranslate: false})).toEqual({enabled: false, defaultLanguage: "es"})
        expect(await resolveAutoTranslate({defaultLanguage: "fr"})).toEqual({enabled: true, defaultLanguage: "fr"})
    })

    test("parseDetectedLanguage extracts supported ISO codes and rejects unknown/invalid values", () => {
        expect(parseDetectedLanguage("es")).toBe("es")
        expect(parseDetectedLanguage(" PT. ")).toBe("pt")
        expect(parseDetectedLanguage('"fr"')).toBe("fr")
        expect(parseDetectedLanguage("pt-BR")).toBe("pt")
        expect(parseDetectedLanguage("unknown")).toBeNull()
        expect(parseDetectedLanguage("none")).toBeNull()
        expect(parseDetectedLanguage("und")).toBeNull()
        expect(parseDetectedLanguage("xx")).toBeNull()
        expect(parseDetectedLanguage("")).toBeNull()
    })

    test("sessionVisitorTargetLanguage only returns visitorLanguage when auto-translation is active for a non-default language", () => {
        expect(sessionVisitorTargetLanguage({visitorLanguage: "es", adminLanguage: "en"})).toBe("es")
        expect(sessionVisitorTargetLanguage({visitorLanguage: "en", adminLanguage: undefined})).toBeUndefined()
        expect(sessionVisitorTargetLanguage({visitorLanguage: "en", adminLanguage: "en"})).toBeUndefined()
        expect(sessionVisitorTargetLanguage({visitorLanguage: undefined, adminLanguage: "en"})).toBeUndefined()
    })

    test("detectLanguage prefers decisionModel when set, falls back to translationModel, and parses the language code", async () => {
        const usedModels: string[] = []
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({translationModel: "anthropic/claude-haiku", decisionModel: "openai/gpt-6-luna", defaultModel: "openrouter/free"}),
            chatCompletion: async (opts: {model: string}) => {
                usedModels.push(opts.model)
                return {content: "es"}
            }
        })
        expect(await detectLanguage({text: "Hola, necesito ayuda con mi pedido", project, sessionId: "s1"})).toBe("es")
        expect(usedModels).toEqual(["openai/gpt-6-luna"])

        Object.assign(globalThis, {
            getAppSettings: async () => ({translationModel: "anthropic/claude-haiku", decisionModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async (opts: {model: string}) => {
                usedModels.push(opts.model)
                return {content: "unknown"}
            }
        })
        expect(await detectLanguage({text: "???", project, sessionId: "s1"})).toBeNull()
        expect(usedModels).toEqual(["openai/gpt-6-luna", "anthropic/claude-haiku"])
    })

    test("detectAndActivateSessionLanguage activates translation on 1st message when language differs from default", async () => {
        const sessionUpdates: unknown[] = []
        const messageUpdates: unknown[] = []
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({autoTranslate: false, defaultLanguage: "en", translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async (opts: {messages: Array<{role: string; content: string}>}) => {
                const sys = opts.messages[0]?.content ?? ""
                if (sys.includes("Identify the language")) return {content: "es"}
                return {content: "Hello, I need help"}
            },
            useCollections: async () => ({
                sessions: {
                    updateOne: async (_filter: unknown, update: unknown) => {
                        sessionUpdates.push(update)
                    }
                },
                messages: {
                    updateOne: async (filter: unknown, update: unknown) => {
                        messageUpdates.push({filter, update})
                    }
                }
            })
        })
        const session = {_id: "s1"} as Pick<ChatSession, "_id" | "visitorLanguage" | "adminLanguage" | "languageDetectAttempts">
        const result = await detectAndActivateSessionLanguage({project, session, userMessage: {_id: "m1", content: "Hola, necesito ayuda"}})
        await new Promise((r) => setTimeout(r, 20))

        expect(result).toEqual({visitorLanguage: "es", adminLanguage: "en"})
        expect(session.visitorLanguage).toBe("es")
        expect(session.adminLanguage).toBe("en")
        expect(session.languageDetectAttempts).toBe(1)
        expect(sessionUpdates).toEqual([{$inc: {languageDetectAttempts: 1}}, {$set: {visitorLanguage: "es", adminLanguage: "en"}}])
        expect(messageUpdates).toEqual([{filter: {_id: "m1"}, update: {$set: {"translations.en": "Hello, I need help"}}}])
    })

    test("detectAndActivateSessionLanguage retries on 2nd message and retro-translates prior visitor & AI messages", async () => {
        const sessionUpdates: unknown[] = []
        const messageUpdates: Array<{filter: unknown; update: unknown}> = []
        let detectCount = 0
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({autoTranslate: true, defaultLanguage: "en", translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async (opts: {messages: Array<{role: string; content: string}>}) => {
                const sys = opts.messages[0]?.content ?? ""
                const user = opts.messages[1]?.content ?? ""
                if (sys.includes("Identify the language")) {
                    detectCount++
                    return {content: detectCount === 1 ? "unknown" : "es"}
                }
                return {content: `EN:${user}`}
            },
            useCollections: async () => ({
                sessions: {
                    updateOne: async (_filter: unknown, update: unknown) => {
                        sessionUpdates.push(update)
                    }
                },
                messages: {
                    find: () => ({
                        toArray: async () => [
                            {_id: "m1", role: "user", content: "123"},
                            {_id: "a1", role: "assistant", content: "Hola, ¿en qué puedo ayudarte?"}
                        ]
                    }),
                    updateOne: async (filter: unknown, update: unknown) => {
                        messageUpdates.push({filter, update})
                    }
                }
            })
        })
        const session = {_id: "s1"} as Pick<ChatSession, "_id" | "visitorLanguage" | "adminLanguage" | "languageDetectAttempts">
        const first = await detectAndActivateSessionLanguage({project: {_id: "p1", model: "openai/gpt-4o-mini"}, session, userMessage: {_id: "m1", content: "123"}})
        expect(first).toEqual({visitorLanguage: undefined, adminLanguage: undefined})
        expect(session.languageDetectAttempts).toBe(1)

        const second = await detectAndActivateSessionLanguage({project: {_id: "p1", model: "openai/gpt-4o-mini"}, session, userMessage: {_id: "m2", content: "Necesito ayuda con mi cuenta"}})
        await new Promise((r) => setTimeout(r, 25))
        expect(second).toEqual({visitorLanguage: "es", adminLanguage: "en"})
        expect(session.languageDetectAttempts).toBe(2)
        expect(messageUpdates).toEqual([
            {filter: {_id: "m2"}, update: {$set: {"translations.en": "EN:Necesito ayuda con mi cuenta"}}},
            {filter: {_id: "m1"}, update: {$set: {"translations.en": "EN:123"}}},
            {filter: {_id: "a1"}, update: {$set: {"translations.en": "EN:Hola, ¿en qué puedo ayudarte?"}}}
        ])
    })

    test("detectAndActivateSessionLanguage does not activate when visitor language matches defaultLanguage and stops after 2 attempts", async () => {
        let detectCalls = 0
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({autoTranslate: true, defaultLanguage: "en", translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async () => {
                detectCalls++
                return {content: "en"}
            },
            useCollections: async () => ({
                sessions: {updateOne: async () => {}},
                messages: {updateOne: async () => {}}
            })
        })
        const sameLangSession = {_id: "s1"} as Pick<ChatSession, "_id" | "visitorLanguage" | "adminLanguage" | "languageDetectAttempts">
        const res = await detectAndActivateSessionLanguage({project, session: sameLangSession, userMessage: {_id: "m1", content: "Hello there"}})
        expect(res).toEqual({visitorLanguage: "en", adminLanguage: undefined})
        expect(detectCalls).toBe(1)

        const exhaustedSession = {_id: "s2", languageDetectAttempts: MAX_LANGUAGE_DETECT_ATTEMPTS} as Pick<ChatSession, "_id" | "visitorLanguage" | "adminLanguage" | "languageDetectAttempts">
        const res2 = await detectAndActivateSessionLanguage({project, session: exhaustedSession, userMessage: {_id: "m2", content: "Hola"}})
        expect(res2).toEqual({visitorLanguage: undefined, adminLanguage: undefined})
        expect(detectCalls).toBe(1)
    })

    test("translateText uses translationModel when set, else falls back to project model", async () => {
        const usedModels: string[] = []
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({translationModel: "anthropic/claude-haiku", defaultModel: "openrouter/free"}),
            chatCompletion: async (opts: {model: string}) => {
                usedModels.push(opts.model)
                return {content: "Olá mundo"}
            }
        })
        expect(await translateText({text: "Hello world", targetLanguage: "pt", project, sessionId: "s1"})).toBe("Olá mundo")
        expect(usedModels).toEqual(["anthropic/claude-haiku"])

        Object.assign(globalThis, {getAppSettings: async () => ({translationModel: "", defaultModel: "openrouter/free"})})
        expect(await translateText({text: "Hello world", targetLanguage: "pt", project, sessionId: "s1"})).toBe("Olá mundo")
        expect(usedModels).toEqual(["anthropic/claude-haiku", "openai/gpt-4o-mini"])
    })

    test("returns null when text is unchanged, invalid language, or AI call fails", async () => {
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async () => ({content: "Hello world"})
        })
        expect(await translateText({text: "Hello world", targetLanguage: "en", project})).toBeNull()
        expect(await translateText({text: "Hello world", targetLanguage: "invalid", project})).toBeNull()

        Object.assign(globalThis, {
            chatCompletion: async () => {
                throw new Error("provider down")
            }
        })
        expect(await translateText({text: "Hello world", targetLanguage: "pt", project})).toBeNull()
    })

    test("translateMessageForTarget respects effective global/project toggle and targetLanguage", async () => {
        let called = false
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({autoTranslate: false, defaultLanguage: "en", translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async () => {
                called = true
                return {content: "Hola"}
            }
        })
        expect(await translateMessageForTarget({project: {...project, autoTranslate: false}, sessionId: "s1", targetLanguage: "es", content: "Hello"})).toBeUndefined()
        expect(await translateMessageForTarget({project: {_id: "p1", model: "openai/gpt-4o-mini"}, sessionId: "s1", targetLanguage: "es", content: "Hello"})).toBeUndefined()
        expect(await translateMessageForTarget({project, sessionId: "s1", targetLanguage: undefined, content: "Hello"})).toBeUndefined()
        expect(called).toBe(false)

        expect(await translateMessageForTarget({project, sessionId: "s1", targetLanguage: "es", content: "Hello"})).toEqual({es: "Hola"})
        expect(called).toBe(true)
    })

    test("translateMessageInBackground stores translation on the message document", async () => {
        const updates: Array<{filter: unknown; update: unknown}> = []
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({autoTranslate: false, defaultLanguage: "en", translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async () => ({content: "Preciso de ajuda"}),
            useCollections: async () => ({
                messages: {
                    updateOne: async (filter: unknown, update: unknown) => {
                        updates.push({filter, update})
                    }
                }
            })
        })
        translateMessageInBackground({project, sessionId: "s1", messageId: "m1", targetLanguage: "pt", content: "I need help"})
        await new Promise((r) => setTimeout(r, 20))
        expect(updates).toEqual([{filter: {_id: "m1"}, update: {$set: {"translations.pt": "Preciso de ajuda"}}}])
    })
})

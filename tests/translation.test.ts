import {afterEach, describe, expect, mock, test} from "bun:test"
import type {ChatMessage, ChatSession, Project} from "../shared/types"
import {CHAT_LANGUAGE_CODES, CHAT_LANGUAGES, isValidLanguageCode, languageLabel, languageName} from "../shared/utils/languages"

mock.module("#shared/types", () => import("../shared/types/index.ts"))
mock.module("#shared/utils/ai-providers", () => import("../shared/utils/ai-providers.ts"))
mock.module("#shared/utils/instructions", () => import("../shared/utils/instructions.ts"))
mock.module("#shared/utils/uploads", () => import("../shared/utils/uploads.ts"))
mock.module("#shared/utils/webhook", () => import("../shared/utils/webhook.ts"))

const {publicChatConfig, publicChatMessage, publicChatSession} = await import("../server/utils/chat-public")
const {buildProject, buildProjectUpdate, projectUpdateSchema} = await import("../server/utils/projects")
const {settingsPatchSchema} = await import("../server/utils/settings")
const {translateMessageForTarget, translateMessageInBackground, translateText} = await import("../server/utils/translation")

const globals = ["newId", "allowedHostPatterns", "hasAiProvider", "getAppSettings", "chatCompletion", "useCollections", "searchKnowledge", "streamChatCompletion"] as const
const savedGlobals = new Map(globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))

const {generateAnswer} = await import("../server/utils/rag")

afterEach(() => {
    for (const name of globals) {
        const descriptor = savedGlobals.get(name)
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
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
    test("project defaults autoTranslate to false and allows toggling it", () => {
        Object.assign(globalThis, {newId: () => "proj-1"})
        const project = buildProject({title: "Docs", website: "https://example.com"})
        expect(project.autoTranslate).toBe(false)

        const parsed = projectUpdateSchema.parse({autoTranslate: true})
        expect(parsed.autoTranslate).toBe(true)

        const update = buildProjectUpdate(project, parsed)
        expect(update.$set.autoTranslate).toBe(true)
    })

    test("settingsPatchSchema accepts translationModel", () => {
        expect(settingsPatchSchema.parse({translationModel: "openai/gpt-4o-mini"}).translationModel).toBe("openai/gpt-4o-mini")
        expect(settingsPatchSchema.parse({translationModel: ""}).translationModel).toBe("")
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
        createdAt: new Date(),
        lastMessageAt: new Date()
    }

    test("exposes autoTranslate in publicChatConfig and visitorLanguage in publicChatSession", () => {
        Object.assign(globalThis, {allowedHostPatterns: () => []})
        expect(publicChatConfig(project).autoTranslate).toBe(true)
        expect(publicChatConfig({...project, autoTranslate: false}).autoTranslate).toBe(false)
        expect(publicChatSession(session).visitorLanguage).toBe("pt")
    })

    test("attaches translation to incoming agent/assistant messages only when project toggle and visitorLanguage are active", () => {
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

        expect(publicChatMessage(agentMsg, project, undefined, "pt").translation).toBe("Olá!")
        expect(publicChatMessage(agentMsg, project, undefined, "es").translation).toBe("¡Hola!")
        expect(publicChatMessage(agentMsg, project, undefined, "fr").translation).toBeUndefined()
        expect(publicChatMessage(agentMsg, project, undefined, undefined).translation).toBeUndefined()
        expect(publicChatMessage(agentMsg, {...project, autoTranslate: false}, undefined, "pt").translation).toBeUndefined()
        expect(publicChatMessage(userMsg, project, undefined, "pt").translation).toBeUndefined()
    })
})

describe("server/utils/translation", () => {
    const project: Pick<Project, "_id" | "model" | "autoTranslate"> = {_id: "p1", model: "openai/gpt-4o-mini", autoTranslate: true}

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

    test("translateMessageForTarget skips when project toggle is off or targetLanguage is unset", async () => {
        let called = false
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({translationModel: "", defaultModel: "openrouter/free"}),
            chatCompletion: async () => {
                called = true
                return {content: "Hola"}
            }
        })
        expect(await translateMessageForTarget({project: {...project, autoTranslate: false}, sessionId: "s1", targetLanguage: "es", content: "Hello"})).toBeUndefined()
        expect(await translateMessageForTarget({project, sessionId: "s1", targetLanguage: undefined, content: "Hello"})).toBeUndefined()
        expect(called).toBe(false)

        expect(await translateMessageForTarget({project, sessionId: "s1", targetLanguage: "es", content: "Hello"})).toEqual({es: "Hola"})
        expect(called).toBe(true)
    })

    test("translateMessageInBackground stores translation on the message document", async () => {
        const updates: Array<{filter: unknown; update: unknown}> = []
        Object.assign(globalThis, {
            hasAiProvider: async () => true,
            getAppSettings: async () => ({translationModel: "", defaultModel: "openrouter/free"}),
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

    test("generateAnswer instructs the model to reply in visitorLanguage when autoTranslate is enabled", async () => {
        let systemPrompt = ""
        const now = new Date()
        Object.assign(globalThis, {
            newId: () => "msg-a1",
            getAppSettings: async () => ({globalInstructions: "", defaultModel: "openrouter/free", translationModel: ""}),
            searchKnowledge: async () => [],
            useCollections: async () => ({
                messages: {
                    find: () => ({sort: () => ({limit: () => ({toArray: async () => []})})}),
                    insertOne: async () => {}
                },
                sessions: {updateOne: async () => {}}
            }),
            streamChatCompletion: async function* (opts: {messages: Array<{role: string; content: string}>}) {
                systemPrompt = opts.messages[0]?.content ?? ""
                yield {type: "delta", text: "Olá!"}
            }
        })
        const fullProject: Project = {
            _id: "p1",
            title: "Acme",
            website: "https://acme.test",
            systemInstructions: "",
            model: "openai/gpt-4o-mini",
            temperature: 0.3,
            rateLimit: 20,
            allowedDomains: [],
            refreshIntervalHours: 168,
            showCodeSources: true,
            autoTranslate: true,
            theme: {mode: "dark", accent: "#7c5cff", accent2: "#22d3ee", highlight: "#f5c451", botName: "Acme", welcomeMessage: "Hi", placeholder: "Ask", position: "right", style: "classic", showPoweredBy: true},
            enabled: true,
            createdAt: now,
            updatedAt: now
        }
        const session: ChatSession = {
            _id: "s1",
            projectId: "p1",
            visitorName: "Ana",
            tokenHash: "h",
            userMessageCount: 1,
            messageCount: 1,
            unansweredCount: 0,
            limitReached: false,
            visitorLanguage: "pt",
            createdAt: now,
            lastMessageAt: now
        }
        const userMessage: ChatMessage = {_id: "m1", projectId: "p1", sessionId: "s1", role: "user", content: "Hello", createdAt: now}
        for await (const _ of generateAnswer({project: fullProject, session, userMessage})) {
            // drain
        }
        expect(systemPrompt).toContain("6. Always reply in Portuguese.")
    })
})

import {expect, test} from "bun:test"
import {readFile} from "node:fs/promises"
import {fileURLToPath} from "node:url"
import setmeup from "setmeup"

test("development MongoDB URI matches the local development example and uses a direct connection", async () => {
    const settings = setmeup.newInstance()
    settings.load(fileURLToPath(new URL("../settings.development.json", import.meta.url)))
    const example = await readFile(new URL("../.env.example", import.meta.url), "utf8")
    const exampleUri = example.match(/^RAG_mongodb_uri=(.+)$/m)?.[1]

    expect(exampleUri).toBeDefined()
    expect(settings.settings.mongodb.uri).toBe(exampleUri)
    expect(new URL(settings.settings.mongodb.uri).searchParams.get("directConnection")).toBe("true")
})

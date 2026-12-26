import type {Faq} from "#shared/types"
import {htmlFragmentToMarkdown} from "./ingest/markdown"

/** Known tags and entities: `a < b` or a literal `<promise>` are not treated as HTML. */
const HTML_MARKUP =
    /<\/?(a|abbr|address|article|aside|audio|b|blockquote|body|br|button|canvas|caption|center|cite|code|col|colgroup|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|main|mark|nav|noscript|object|ol|optgroup|option|p|pre|q|rp|rt|ruby|s|script|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|title|tr|u|ul|video)\b[^>]*>|<!--[\s\S]*?-->|&(?:amp|lt|gt|quot|apos|nbsp|#x?[0-9a-f]+);/i

/** Fenced code blocks and inline code spans: literal text that must not be read as HTML. */
const CODE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[`~]*[ \t]*(?=\n|$)|$)|(`+)(?!`)[^\n]*?[^`\n]\3(?!`)/g

/**
 * FAQ text is stored as Markdown: pasted HTML fragments are converted, plain text is kept.
 * Code blocks and spans are set aside first, so Markdown that mentions tags is left untouched.
 * The original text survives when the conversion would leave nothing.
 */
export function faqTextToMarkdown(text: string): string {
    const code: string[] = []
    const masked = text.replace(CODE, (m) => `zzfaqcode${code.push(m) - 1}zz`)
    if (!HTML_MARKUP.test(masked)) return text
    const converted = htmlFragmentToMarkdown(masked)
    if (!converted) return text
    return converted.replace(/zzfaqcode(\d+)zz/g, (_, i) => code[Number(i)] ?? "")
}

export function faqToMarkdown(faq: Pick<Faq, "question" | "answer">): string {
    return `Q: ${faq.question.trim()}\n\nA: ${faq.answer.trim()}`
}

/** Rounds `indexFaq` takes at most: one to write and one to check, plus some for changes made meanwhile */
const INDEX_ROUNDS = 10

/**
 * Makes the search index match the stored FAQ entry: one chunk with its current text, or none when it was deleted. Safe to run
 * several times at once: each run checks the entry again after its own writes, so whichever writes last leaves the current text.
 * When the text can't be embedded the entry is left out of the index, rather than found by its previous text.
 */
export async function indexFaq({_id: faqId}: Pick<Faq, "_id">): Promise<void> {
    const {faqs, chunks} = await useCollections()
    for (let round = 0; round < INDEX_ROUNDS; round++) {
        // Read before the entry: the chunks of a newer text can't be among those removed below
        const indexed = await chunks
            .find({documentId: faqId, sourceType: "faq"}, {projection: {hash: 1}})
            .sort({_id: 1})
            .toArray()
        const faq = await faqs.findOne({_id: faqId})
        if (!faq) return void (await chunks.deleteMany({documentId: faqId, sourceType: "faq"}))
        const content = faqToMarkdown(faq)
        const hash = sha256(content)
        // Two runs can index the same text: all of them keep the first chunk
        const current = indexed.find((c) => c.hash === hash)
        const outdated = indexed.filter((c) => c !== current).map((c) => c._id)
        if (current && !outdated.length) return
        const removeOutdated = async () => void (outdated.length && (await chunks.deleteMany({_id: {$in: outdated}})))
        if (!current) {
            const {embeddings, key} = await createEmbeddings([content], {purpose: "Faqs.embed", projectId: faq.projectId}).catch(async (err) => {
                await removeOutdated()
                throw err
            })
            // Edited or deleted while it was embedded
            const stored = await faqs.findOne({_id: faqId})
            if (!stored || faqToMarkdown(stored) !== content) continue
            await chunks.insertOne({
                _id: newId(),
                projectId: faq.projectId,
                sourceId: faqId,
                documentId: faqId,
                sourceType: "faq",
                title: faq.question.slice(0, 200),
                heading: "FAQ",
                content,
                hash,
                embedding: embeddings[0]!,
                embeddingModel: key,
                tokens: estimateTokens(content),
                createdAt: new Date()
            })
        }
        await removeOutdated()
    }
    throw new Error("The FAQ entry kept changing while it was indexed")
}

/**
 * Deletes a FAQ entry of a project, then its chunks and the links of the questions it was created from. The entry goes first, so an
 * indexing or linking still running sees that it is gone and cleans up after itself. Can be repeated when a step failed: false only
 * when there was nothing left to delete.
 */
export async function deleteFaq(projectId: string, faqId: string): Promise<boolean> {
    const {faqs, chunks, questions} = await useCollections()
    const {deletedCount} = await faqs.deleteOne({_id: faqId, projectId})
    const [removed, unlinked] = await Promise.all([chunks.deleteMany({projectId, documentId: faqId, sourceType: "faq"}), questions.updateMany({projectId, faqId}, {$unset: {faqId: ""}})])
    return deletedCount + removed.deletedCount + unlinked.matchedCount > 0
}

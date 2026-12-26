import {z} from "zod"

const schema = z.object({
    /** `answeredAt` of the answer shown when it was added. Required: without it an answer nobody reviewed could be published. */
    answeredAt: z.iso.datetime("Reload the page and try again").transform((at) => new Date(at)),
    /** Confirms adding the answer of a user-specific question */
    allowUserSpecific: z.boolean().optional()
})

/** Adds the answer of an answered question to the project's FAQ, when it was not added while replying. */
export default defineEventHandler(async (event) => {
    const {user, project} = await requireProjectAccess(event, "questions:reply")
    const qid = getRouterParam(event, "qid")
    const body = await readZodBody(event, schema)
    const {questions} = await useCollections()
    const question = await questions.findOne({_id: qid, projectId: project._id}, {projection: {_id: 1}})
    if (!question) throw createError({statusCode: 404, statusMessage: "Question not found"})
    return addAnswerToFaq(question._id, user.email, body)
})

/** Adds the answer of an answered question to the project's FAQ, when it was not added while replying. */
export default defineEventHandler(async (event) => {
    const {user, project} = await requireProjectAccess(event, "questions:reply")
    const qid = getRouterParam(event, "qid")
    const {questions} = await useCollections()
    const question = await questions.findOne({_id: qid, projectId: project._id}, {projection: {_id: 1}})
    if (!question) throw createError({statusCode: 404, statusMessage: "Question not found"})
    return addAnswerToFaq(question._id, user.email)
})

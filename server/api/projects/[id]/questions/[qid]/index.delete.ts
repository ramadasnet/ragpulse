/** Deletes an escalated question. Its conversation and any FAQ entry created from the answer are kept. */
export default defineEventHandler(async (event) => {
    const {user, project} = await requireProjectAccess(event, "questions:reply")
    const qid = getRouterParam(event, "qid")
    const {questions} = await useCollections()
    const question = await questions.findOne({_id: qid, projectId: project._id}, {projection: {_id: 1}})
    if (!question) throw createError({statusCode: 404, statusMessage: "Question not found"})
    await deleteQuestion(question._id, user.email)
    return {ok: true}
})

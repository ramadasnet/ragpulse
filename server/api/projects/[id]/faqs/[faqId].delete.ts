import logger from "../../../../utils/logger"

export default defineEventHandler(async (event) => {
    const {user, project} = await requireProjectAccess(event, "sources:manage")
    const faqId = getRouterParam(event, "faqId")
    if (!(await deleteFaq(project._id, faqId!))) throw createError({statusCode: 404, statusMessage: "FAQ not found"})
    logger.info("Faqs.delete", `FAQ ${faqId}`, `Project ${project._id}`, `By ${user.email}`)
    return {ok: true}
})

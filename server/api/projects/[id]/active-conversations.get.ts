import {VISITOR_PRESENT_MS} from "../../../utils/questions"

export default defineEventHandler(async (event) => {
    const {project} = await requireProjectAccess(event, "settings:edit")
    const {sessions} = await useCollections()
    const count = await sessions.countDocuments({
        projectId: project._id,
        endedAt: {$exists: false},
        finishedAt: {$exists: false},
        visitorAway: {$ne: true},
        visitorSeenAt: {$gt: new Date(Date.now() - VISITOR_PRESENT_MS)}
    })
    return {count}
})

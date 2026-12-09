import {VISITOR_PRESENT_MS} from "../../../utils/questions"

export default defineEventHandler(async (event) => {
    const {project} = await requireProjectAccess(event, "settings:edit")
    const {sessions} = await useCollections()
    const cutoff = new Date(Date.now() - VISITOR_PRESENT_MS)
    const count = await sessions.countDocuments({
        projectId: project._id,
        endedAt: {$exists: false},
        finishedAt: {$exists: false},
        visitorAway: {$ne: true},
        $or: [{visitorSeenAt: {$gt: cutoff}}, {visitorPresentAt: {$gt: cutoff}}]
    })
    return {count}
})

export default defineEventHandler(async (event) => {
    const {user, project} = await requireProjectAccess(event)
    const app = await getAppSettings()
    return {
        ...projectForUser(user, project),
        permissions: projectPermissions(user, project._id),
        globalAutoTranslate: !!app.autoTranslate,
        globalDefaultLanguage: app.defaultLanguage || "en"
    }
})

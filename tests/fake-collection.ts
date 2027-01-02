type Doc = Record<string, any>

const time = (value: unknown) => (value instanceof Date ? value.getTime() : value) as any
/** Values at a dotted path, one per element when it goes through an array (`sending.id`). */
const at = (doc: Doc, path: string): any[] => path.split(".").reduce<any[]>((values, key) => values.flat().map((v) => v?.[key]), [doc])

function matchesValue(values: any[], cond: any): boolean {
    if (!cond || typeof cond !== "object" || cond instanceof Date) return values.some((v) => time(v) === time(cond) || (Array.isArray(v) && v.includes(cond)))
    return Object.entries(cond).every(([op, arg]: [string, any]) => {
        if (op === "$exists") return values.some((v) => v !== undefined) === arg
        if (op === "$ne") return !matchesValue(values, arg)
        if (op === "$not") return !matchesValue(values, arg)
        if (op === "$in") return values.flat().some((v) => arg.includes(v))
        if (op === "$elemMatch") return values.flat().some((v) => v && matches(v, arg))
        if (op === "$gt") return values.flat().some((v) => time(v) > time(arg))
        if (op === "$gte") return values.flat().some((v) => time(v) >= time(arg))
        if (op === "$lt") return values.flat().some((v) => time(v) < time(arg))
        if (op === "$lte") return values.flat().some((v) => time(v) <= time(arg))
        throw new Error(`Unsupported operator ${op}`)
    })
}

function matches(doc: Doc, filter: Doc): boolean {
    return Object.entries(filter).every(([key, cond]) => (key === "$or" ? cond.some((f: Doc) => matches(doc, f)) : matchesValue(at(doc, key), cond)))
}

/** Aggregation expression: fields, `$eq`, `$ifNull` and objects of them (missing fields are left out). */
function evaluate(doc: Doc, expr: any): any {
    if (typeof expr === "string" && expr.startsWith("$")) return at(doc, expr.slice(1))[0]
    if (!expr || typeof expr !== "object" || expr instanceof Date) return expr
    if (expr.$eq) return evaluate(doc, expr.$eq[0]) === evaluate(doc, expr.$eq[1])
    if (expr.$ifNull) return evaluate(doc, expr.$ifNull[0]) ?? evaluate(doc, expr.$ifNull[1])
    return Object.fromEntries(
        Object.entries(expr)
            .map(([key, value]) => [key, evaluate(doc, value)])
            .filter(([, value]) => value !== undefined)
    )
}

function apply(doc: Doc, update: any, filter: Doc): void {
    if (Array.isArray(update)) {
        const next = evaluate(doc, update[0].$replaceWith)
        for (const key of Object.keys(doc)) delete doc[key]
        Object.assign(doc, next)
        return
    }
    for (const op of Object.keys(update)) if (!["$set", "$unset", "$inc", "$max", "$push", "$addToSet", "$pull"].includes(op)) throw new Error(`Unsupported update ${op}`)
    for (const [path, value] of Object.entries(update.$set ?? {})) {
        // `list.$.field` sets the element matched by `list.id` in the filter
        const [list, field] = path.split(".$.")
        if (field) doc[list!].find((item: Doc) => item.id === filter[`${list}.id`])[field] = value
        else {
            const keys = path.split(".")
            const last = keys.pop()!
            keys.reduce((target, key) => (target[key] ??= {}), doc)[last] = value
        }
    }
    for (const key of Object.keys(update.$unset ?? {})) delete doc[key]
    for (const [key, value] of Object.entries<any>(update.$inc ?? {})) doc[key] = (doc[key] ?? 0) + value
    for (const [key, value] of Object.entries<any>(update.$max ?? {})) if (doc[key] === undefined || time(value) > time(doc[key])) doc[key] = value
    for (const [key, value] of Object.entries(update.$push ?? {})) doc[key] = [...(doc[key] ?? []), value]
    for (const [key, value] of Object.entries(update.$addToSet ?? {})) if (!(doc[key] ?? []).some((item: unknown) => time(item) === time(value))) doc[key] = [...(doc[key] ?? []), value]
    for (const [key, value] of Object.entries<any>(update.$pull ?? {})) if (doc[key]) doc[key] = doc[key].filter((item: Doc) => !matches(item, value))
}

/** In-memory MongoDB collection with the operators question replies and deletions use. Throws on unsupported ones. */
export function fakeCollection() {
    const docs: Doc[] = []
    const copy = (doc?: Doc) => (doc ? structuredClone(doc) : null)
    const find = (filter: Doc, options: {sort?: Record<string, 1 | -1>; limit?: number} = {}) => {
        let list = docs.filter((doc) => matches(doc, filter))
        const cursor = {
            sort: (order: Record<string, 1 | -1>) => {
                const [key, direction] = Object.entries(order)[0]!
                list = [...list].sort((a, b) => (time(a[key]) < time(b[key]) ? -1 : time(a[key]) > time(b[key]) ? 1 : 0) * direction)
                return cursor
            },
            limit: (n: number) => {
                list = list.slice(0, n)
                return cursor
            },
            toArray: async () => list.map((doc) => copy(doc)!)
        }
        if (options.sort) cursor.sort(options.sort)
        if (options.limit !== undefined) cursor.limit(options.limit)
        return cursor
    }
    const update = (filter: Doc, change: unknown) => {
        const doc = docs.find((d) => matches(d, filter))
        const before = copy(doc)
        if (doc) apply(doc, change, filter)
        return {before, after: copy(doc)}
    }
    return {
        find,
        findOne: async (filter: Doc, options: {sort?: Record<string, 1 | -1>} = {}) => (options.sort ? find(filter).sort(options.sort) : find(filter)).toArray().then((list) => list[0] ?? null),
        countDocuments: async (filter: Doc) => docs.filter((doc) => matches(doc, filter)).length,
        insertOne: async (doc: Doc) => void docs.push(structuredClone(doc)),
        updateOne: async (filter: Doc, change: unknown) => {
            const count = update(filter, change).before ? 1 : 0
            return {matchedCount: count, modifiedCount: count}
        },
        updateMany: async (filter: Doc, change: unknown) => {
            const found = docs.filter((doc) => matches(doc, filter))
            for (const doc of found) apply(doc, change, filter)
            return {matchedCount: found.length, modifiedCount: found.length}
        },
        findOneAndUpdate: async (filter: Doc, change: unknown, {returnDocument}: {returnDocument: "before" | "after"}) => update(filter, change)[returnDocument],
        deleteOne: async (filter: Doc) => {
            const index = docs.findIndex((doc) => matches(doc, filter))
            if (index >= 0) docs.splice(index, 1)
            return {deletedCount: index >= 0 ? 1 : 0}
        },
        deleteMany: async (filter: Doc) => {
            const before = docs.length
            docs.splice(0, before, ...docs.filter((doc) => !matches(doc, filter)))
            return {deletedCount: before - docs.length}
        }
    }
}

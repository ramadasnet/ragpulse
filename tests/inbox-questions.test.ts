import {describe, expect, test} from "bun:test"
import {mergeQuestions, type InboxQuestion} from "../app/utils/questions"

const question = (_id: string, change: Partial<InboxQuestion> = {}) => ({_id, status: "open", question: "?", ...change}) as InboxQuestion

describe("refreshing the inbox list", () => {
    test("adds new questions on top and updates the ones of the tab", () => {
        const items = [question("a"), question("b")]
        expect(mergeQuestions(items, [question("new"), question("a", {userSpecific: true}), question("b")])).toEqual([question("new"), question("a", {userSpecific: true}), question("b")])
    })

    test("a question whose FAQ entry was deleted stays, without the link", () => {
        const items = [question("a", {status: "answered", faqId: "faq"}), question("b", {status: "answered", faqId: "faq2"})]
        const merged = mergeQuestions(items, [items[1]!], {asked: ["a"], found: [question("a", {status: "answered"})]})
        expect(merged).toEqual([question("a", {status: "answered"}), items[1]!])
        expect(merged[0]!.faqId).toBeUndefined()
    })

    test("an answered question kept in the Open tab gets its translation, status and link", () => {
        const answered = question("a", {status: "answered", answer: "Ciao"})
        const translated = {...answered, answerTranslation: {language: "en", text: "Hi"}, faqId: "faq"}
        expect(mergeQuestions([answered], [], {asked: ["a"], found: [translated]})).toEqual([translated])
        expect(mergeQuestions([answered], [], {asked: ["a"], found: [question("a", {status: "dismissed"})]})[0]!.status).toBe("dismissed")
    })

    test("removes only questions that were asked for and not found", () => {
        const items = [question("deleted"), question("past-the-limit"), question("not-asked")]
        expect(mergeQuestions(items, [], {asked: ["deleted", "past-the-limit"], found: [items[1]!]})).toEqual([items[1]!, items[2]!])
    })

    test("a failed request removes nothing", () => {
        const items = [question("a"), question("b")]
        expect(mergeQuestions(items, [question("b")], null)).toEqual(items)
    })
})

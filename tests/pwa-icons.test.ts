import {expect, test} from "bun:test"

// Walks PNG chunks from the end of the signature through IEND and returns their 4-byte type codes.
const pngChunkTypes = (png: Buffer): string[] => {
    const types: string[] = []
    let offset = 8
    while (offset + 12 <= png.length) {
        const length = png.readUInt32BE(offset)
        const nextOffset = offset + 12 + length
        expect(nextOffset).toBeLessThanOrEqual(png.length)
        const type = png.toString("ascii", offset + 4, offset + 8)
        types.push(type)
        offset = nextOffset
        if (type === "IEND") break
    }
    return types
}

test("the admin PWA ships adaptive and standard launcher icons at both sizes", async () => {
    const publicDir = new URL("../public/", import.meta.url)
    const manifest = await Bun.file(new URL("manifest.webmanifest", publicDir)).json()

    for (const size of [192, 512]) {
        for (const purpose of ["maskable", "any"]) {
            const icon = manifest.icons.find((entry: {purpose: string; sizes: string}) => entry.purpose === purpose && entry.sizes === `${size}x${size}`)
            expect(icon).toBeDefined()
            expect(icon.type).toBe("image/png")

            const png = Buffer.from(await Bun.file(new URL(icon.src.slice(1), publicDir)).arrayBuffer())
            expect(png.toString("ascii", 12, 16)).toBe("IHDR")
            expect(png.readUInt32BE(16)).toBe(size)
            expect(png.readUInt32BE(20)).toBe(size)
            if (purpose === "maskable") {
                expect(png[25]).toBe(2) // Opaque RGB
                const chunks = pngChunkTypes(png)
                expect(chunks).toContain("IEND")
                expect(chunks).not.toContain("tRNS")
            }
        }
    }
})

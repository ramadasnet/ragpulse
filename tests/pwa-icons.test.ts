import {expect, test} from "bun:test"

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
            if (purpose === "maskable") expect(png[25]).toBe(2) // Opaque RGB
        }
    }
})

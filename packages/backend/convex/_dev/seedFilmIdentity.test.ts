/// <reference types="vite/client" />
import { register as registerAggregate } from "@convex-dev/aggregate/test"
import { register as registerBetterAuth } from "@convex-dev/better-auth/test"
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test"
import { convexTest } from "convex-test"
import { afterEach, describe, expect, test, vi } from "vitest"

import { internal } from "../_generated/api"
import { derivePinHash } from "../lib/pin"
import schema from "../schema"

const modules = import.meta.glob("/convex/**/*.ts")

function makeTestClient() {
  const t = convexTest(schema, modules)
  registerAggregate(t, "kycByStatus")
  registerAggregate(t, "usersByLoa")
  registerAggregate(t, "usersByProfile")
  registerBetterAuth(t)
  registerRateLimiter(t)
  return t
}

// Plus petit JPEG reconnu par l'en-tête : le seed ne lit que la signature.
const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 0, 0x10))

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("_dev/seedFilmIdentity", () => {
  test("crée une identité vérifiée de niveau 2, joignable par son PIN, sans pièce lue", async () => {
    vi.stubEnv("CONVEX_CLOUD_URL", "https://pleasant-platypus-379.convex.cloud")
    const t = makeTestClient()
    const first = await t.action(internal._dev.seedFilmIdentity.seedGaelle, { portraitBase64: JPEG })
    expect(first).toMatchObject({ email: "gaelle.ndjave@idn.ga", created: true })

    const state = await t.run(async (ctx) => ({
      profile: await ctx.db.query("userProfile").withIndex("by_userId", (q) => q.eq("userId", first.userId)).unique(),
      kyc: await ctx.db.query("kycRequest").withIndex("by_userId", (q) => q.eq("userId", first.userId)).collect(),
    }))
    expect(state.profile).toMatchObject({ loa: 2, idnId: first.idnId })
    expect(state.profile?.pivot).toMatchObject({ firstName: "Gaëlle", lastName: "NDJAVE" })
    expect(state.profile?.pinHash).toBe(await derivePinHash("583005", first.userId))
    expect(state.profile?.photoStorageRef).toBeDefined()
    // Aucune lecture automatique de pièce n'est revendiquée.
    expect(state.kyc).toHaveLength(1)
    expect(state.kyc[0]).toMatchObject({ status: "approved", ocrAvailable: false, documentImages: {} })

    // Rejouable : même compte, même IDN, une seule demande de vérification.
    const second = await t.action(internal._dev.seedFilmIdentity.seedGaelle, { portraitBase64: JPEG })
    expect(second).toMatchObject({ userId: first.userId, idnId: first.idnId, created: false })
    const kycCount = await t.run(async (ctx) =>
      (await ctx.db.query("kycRequest").withIndex("by_userId", (q) => q.eq("userId", first.userId)).collect()).length,
    )
    expect(kycCount).toBe(1)
  })

  test("refuse la production", async () => {
    vi.stubEnv("CONVEX_CLOUD_URL", "https://flexible-panda-248.convex.cloud")
    const t = makeTestClient()
    await expect(
      t.action(internal._dev.seedFilmIdentity.seedGaelle, { portraitBase64: JPEG }),
    ).rejects.toThrow(/production/)
  })
})

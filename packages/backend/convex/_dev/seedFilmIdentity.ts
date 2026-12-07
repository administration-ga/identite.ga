import { ConvexError, v } from "convex/values"

import { components, internal } from "../_generated/api"
import { internalAction } from "../_generated/server"
// Wrapper à TRIGGERS : on écrit dans `userProfile` et `kycRequest`.
import { internalMutation } from "../functions"
import { isProductionDeployment } from "../lib/deployment"
import { derivePivotKeys } from "../lib/identity"
import { generateIdnId } from "../lib/idnId"
import { derivePinHash } from "../lib/pin"

/**
 * Identité FICTIVE de Gaëlle NDJAVE, personnage du film 5 de la série
 * « Écosystème Affaires étrangères » (DÉVELOPPEMENT UNIQUEMENT, la
 * production est refusée).
 *
 * Reproduit l'état d'une inscription terminée (`onboarding.completeSignup`)
 * puis d'une vérification de niveau 2 approuvée (`kyc.mutations.approveAuto`) :
 * adresse IDN, PIN, pivot, photo, iBoîte, préférences, journal. Sans pièce
 * réelle : la demande de vérification ne porte que la photo de soi, sans
 * lecture automatique de pièce, et aucune empreinte faciale n'entre en
 * galerie. Aucune notification ni aucun courriel ne part.
 *
 * La personne se connecte ensuite par le vrai parcours (adresse IDN + PIN),
 * ce qui ouvre les sessions montrées à l'écran.
 *
 *   bunx convex run _dev/seedFilmIdentity:seedGaelle '{"portraitBase64":"…"}'
 *
 * Rejouable : le compte existant est remis dans l'état du film. Suppression :
 * depuis sa fiche de la console d'administration (« Supprimer »).
 */

const HANDLE = "gaelle.ndjave"
const EMAIL = `${HANDLE}@idn.ga`
/** PIN du film, le même que sur CONSULAT.GA (compte fictif). */
const PIN = "583005"
const PIVOT = {
  firstName: "Gaëlle",
  lastName: "NDJAVE",
  dateOfBirth: "1996-05-14",
  gender: "F" as const,
  birthPlace: "Port-Gentil",
  nationality: "GA",
  // Tranche réservée à la fiction (06 39 98).
  phone: "+33639980051",
}
const MAX_PORTRAIT_BYTES = 1_500_000

function refuseProduction() {
  if (isProductionDeployment()) {
    throw new ConvexError({
      code: "FORBIDDEN_IN_PRODUCTION",
      message: "Identité de film interdite en production.",
    })
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function imageMimeType(bytes: Uint8Array): "image/jpeg" | "image/png" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg"
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png"
  return null
}

export const seedGaelle = internalAction({
  args: { portraitBase64: v.string() },
  returns: v.object({ userId: v.string(), idnId: v.string(), email: v.string(), created: v.boolean() }),
  handler: async (ctx, args): Promise<{ userId: string; idnId: string; email: string; created: boolean }> => {
    refuseProduction()
    const bytes = decodeBase64(args.portraitBase64)
    const mimeType = imageMimeType(bytes)
    if (!mimeType) throw new ConvexError({ code: "INVALID", message: "Portrait : JPEG ou PNG attendu." })
    if (bytes.byteLength > MAX_PORTRAIT_BYTES) {
      throw new ConvexError({ code: "INVALID", message: "Portrait : 1,5 Mo au plus." })
    }
    const photo = await ctx.storage.store(new Blob([bytes as BlobPart], { type: mimeType }))
    return await ctx.runMutation(internal._dev.seedFilmIdentity._upsertGaelle, { photo })
  },
})

export const _upsertGaelle = internalMutation({
  args: { photo: v.id("_storage") },
  returns: v.object({ userId: v.string(), idnId: v.string(), email: v.string(), created: v.boolean() }),
  handler: async (ctx, args) => {
    refuseProduction()
    const now = Date.now()

    // 1. Compte Better Auth, adresse @idn.ga vérifiée par construction.
    const found = (await ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: "user",
      where: [{ field: "email", value: EMAIL }],
    })) as { _id: string } | null
    let userId: string
    if (found) {
      userId = found._id
      await ctx.runMutation(components.betterAuth.adapter.updateOne, {
        input: {
          model: "user",
          where: [{ field: "_id", value: userId, operator: "eq" }],
          update: { name: `${PIVOT.firstName} ${PIVOT.lastName}`, emailVerified: true, updatedAt: now },
        },
      })
    } else {
      const created = (await ctx.runMutation(components.betterAuth.adapter.create, {
        input: {
          model: "user",
          data: {
            email: EMAIL,
            name: `${PIVOT.firstName} ${PIVOT.lastName}`,
            emailVerified: true,
            createdAt: now,
            updatedAt: now,
          },
        },
      })) as { _id: string }
      userId = created._id
    }

    // 2. Profil : niveau 2, pivot, PIN, photo, téléphone de fiction vérifié.
    const pinHash = await derivePinHash(PIN, userId)
    const keys = derivePivotKeys(PIVOT)
    const existing = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .unique()
    const data = {
      profileType: "citizen" as const,
      loa: 2 as const,
      pivot: PIVOT,
      pivotKey: keys.pivotKey,
      phoneKey: keys.phoneKey,
      pinHash,
      photoStorageRef: args.photo,
      phoneVerifiedAt: now,
      updatedAt: now,
    }
    let idnId: string
    if (existing) {
      idnId = existing.idnId ?? (await generateIdnId(ctx))
      const previousPhoto = existing.photoStorageRef
      await ctx.db.patch(existing._id, { ...data, idnId })
      if (previousPhoto && previousPhoto !== args.photo) await ctx.storage.delete(previousPhoto)
    } else {
      idnId = await generateIdnId(ctx)
      await ctx.db.insert("userProfile", { userId, idnId, ...data, pivotUpdatedAt: now, createdAt: now })
      await ctx.db.insert("userPreference", {
        userId,
        language: "fr",
        theme: "auto",
        accessibility: { fontSize: "md", reducedMotion: false, highContrast: false },
        createdAt: now,
        updatedAt: now,
      })
      await ctx.db.insert("notificationPreference", {
        userId,
        email: { security: true, kyc: true, consent: true, comms: false },
        inApp: { security: true, kyc: true, consent: true, comms: true },
        updatedAt: now,
      })
      await ctx.runMutation(internal.audit.recordAudit, {
        actorId: userId,
        action: "account_created",
        targetType: "user",
        targetId: userId,
        metadata: { profileType: "citizen", idnId, idnHandle: HANDLE, film: 5 },
      })
      await ctx.runMutation(internal.iboite.accounts.ensurePersonal, { userId, idnHandle: HANDLE })
      await ctx.runMutation(internal.cv.cvs.ensureDefaultForUser, { userId })
    }

    // 3. Vérification de niveau 2 approuvée : photo de soi, sans lecture de pièce.
    const kyc = await ctx.db
      .query("kycRequest")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first()
    const kycData = {
      documentType: "passport" as const,
      documentImages: {},
      selfieImage: args.photo,
      status: "approved" as const,
      score: 90,
      faceMatchScore: 92,
      livenessVerdict: "real" as const,
      ocrAvailable: false,
      biometricAvailable: true,
      submittedAt: now - 2 * 24 * 60 * 60 * 1000,
      reviewedAt: now - 24 * 60 * 60 * 1000,
      updatedAt: now,
    }
    if (kyc) {
      await ctx.db.patch(kyc._id, kycData)
    } else {
      const kycRequestId = await ctx.db.insert("kycRequest", { userId, ...kycData, createdAt: now })
      await ctx.runMutation(internal.audit.recordAudit, {
        action: "kyc_approved",
        targetType: "kyc",
        targetId: kycRequestId,
        metadata: { auto: true, score: kycData.score, film: 5 },
      })
    }

    return { userId, idnId, email: EMAIL, created: !existing }
  },
})

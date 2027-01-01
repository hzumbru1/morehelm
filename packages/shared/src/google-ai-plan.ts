/**
 * Google AI Ultra through OpenCode: the facts hub and web share.
 *
 * Google lets personal Google AI Ultra subscribers sign in to OpenCode
 * with Google (`/connect` → "Google AI Ultra plan" → "Sign in with
 * Google"); the plan's models then appear under the `google-ai-plan`
 * provider (`google-ai-plan/gemini-4-neon`, …) on their own pooled
 * allowance. MoreHelm never performs or copies that sign-in: it only
 * detects it structurally and explains how to do it on the computer.
 */

/** OpenCode's provider (and auth-integration) id for the plan. */
export const GOOGLE_AI_PLAN_PROVIDER_ID = 'google-ai-plan'

/** How MoreHelm names the plan's provider wherever it is shown. */
export const GOOGLE_AI_PLAN_DISPLAY_NAME = 'Google AI Ultra'

/**
 * A device's Google AI Ultra sign-in state. Structural only: it never
 * carries an account label, token or any other credential material.
 *
 * The field is absent on a providers response when the hub could not
 * tell — a remote device whose discovery shows no plan models, or a
 * local device whose auth listing could not be read — so the UI must
 * not read absence as "not signed in".
 */
export interface GoogleAiPlanStatus {
  /**
   * A Google AI plan sign-in exists: the device's OpenCode auth listing
   * shows one (local devices), or the device offers `google-ai-plan/*`
   * models (any device).
   */
  signedIn: boolean
  /** How many `google-ai-plan/*` models discovery found on the device. */
  models: number
}

/** Whether a model id belongs to the Google AI plan provider. */
export function isGoogleAiPlanModelId(modelId: string): boolean {
  return modelId.startsWith(`${GOOGLE_AI_PLAN_PROVIDER_ID}/`)
}

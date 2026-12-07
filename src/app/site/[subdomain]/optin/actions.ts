"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { requireSiteSubAccount } from "../data";
import { siteOptInCategories, siteProfile } from "@/lib/siteProfiles";
import { optInDisclosureText, OPT_IN_CATEGORY_FIELD_NAME } from "@/lib/optInCategories";

const schema = z.object({
  name: z.string().min(1, "Name is required"),
  email: z.string().email("Enter a valid email address"),
  phone: z.string().min(7, "Enter a valid phone number"),
});
// For sites with their own consent boxes, where the phone number may be left blank.
const optionalPhoneSchema = schema.extend({
  phone: z.union([z.literal(""), z.string().min(7, "Enter a valid phone number")]),
});

export type OptInState = { error?: string; ok?: boolean };

export async function submitOptIn(
  subdomain: string,
  program: string | undefined,
  _prev: OptInState,
  formData: FormData,
): Promise<OptInState> {
  const consentForm = siteProfile(subdomain)?.consentForm;
  const parsed = (consentForm ? optionalPhoneSchema : schema).safeParse({
    name: formData.get("name"),
    email: formData.get("email"),
    phone: formData.get("phone"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }

  // Agreeing to the Privacy Policy/Terms is required to submit the form at
  // all; SMS opt-in is a separate, optional consent — a submission can exist
  // with zero categories accepted, matching "Consent is not a condition of
  // purchase" in the site's own Privacy Policy.
  if (!consentForm && formData.get("agreeToTerms") !== "on") {
    return { error: "You must agree to the Privacy Policy and Terms of Service to continue." };
  }

  const subAccount = await requireSiteSubAccount(subdomain);
  const categories = siteOptInCategories(
    siteProfile(subdomain),
    subAccount.campaigns.map((c) => c.useCase),
    program,
  );
  const acceptedCategories = categories.filter((c) => formData.get(OPT_IN_CATEGORY_FIELD_NAME(c)) === "on");

  if (!parsed.data.phone && acceptedCategories.length > 0) {
    return { error: "Add a mobile number to receive texts, or uncheck the text message boxes." };
  }

  const siteBoxes = consentForm?.boxes(subAccount.businessName);
  const consentText = siteBoxes
    ? [
        ...siteBoxes.filter((box) => acceptedCategories.includes(box.category)).map((box) => box.statement),
        "Consent is not a condition of purchase. Mobile opt-in information will not be sold or shared with third parties. See our Privacy Policy and SMS Terms.",
      ].join(" ")
    : [
        `I have read and agree to ${subAccount.businessName}'s Privacy Policy and Terms of Service.`,
        ...acceptedCategories.map((c) => optInDisclosureText(c, subAccount.businessName, siteProfile(subdomain)?.smsSubject)),
      ].join(" ");

  await db.optInSubmission.create({
    data: {
      subAccountId: subAccount.id,
      name: parsed.data.name,
      email: parsed.data.email,
      phone: parsed.data.phone,
      consentText,
      smsOptedIn: acceptedCategories.length > 0,
    },
  });

  await db.statusEvent.create({
    data: {
      subAccountId: subAccount.id,
      entityType: "SUB_ACCOUNT",
      message:
        acceptedCategories.length > 0
          ? `New sign-up via ${subdomain}/optin (${parsed.data.name}) — SMS opt-in: ${acceptedCategories.join(", ")}.`
          : `New sign-up via ${subdomain}/optin (${parsed.data.name}) — no SMS opt-in selected.`,
      actor: "system",
    },
  });

  return { ok: true };
}

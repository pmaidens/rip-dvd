import type { DataAccess } from "@rip-dvd/data-access";

import { parseMutationKey } from "./mutation-key.js";

// Artwork tags use ISO 639-1 language codes without region subtags.
export const ARTWORK_LANGUAGES: readonly string[] = (
  "aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy " +
  "da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz " +
  "ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv " +
  "mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw " +
  "sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty " +
  "ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
).split(" ");

const artworkLanguages = new Set(ARTWORK_LANGUAGES);

export class InvalidArtworkLanguageInputError extends Error {}

export function setArtworkLanguage(access: DataAccess, input: unknown) {
  const fields = typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown> : {};
  const { mutationKey: key, expectedRevision, language: suppliedLanguage, ...extra } = fields;
  const mutationKey = parseMutationKey(key);
  const language = typeof suppliedLanguage === "string" ? suppliedLanguage.trim().toLowerCase() : "";
  if (Object.keys(extra).length || typeof expectedRevision !== "number" ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !artworkLanguages.has(language)) {
    throw new InvalidArtworkLanguageInputError("Provide the reviewed revision and an ISO 639-1 Artwork language code.");
  }
  return access.artworkLanguage.save({ mutationKey, expectedRevision, language });
}

import { wordlist } from "@scure/bip39/wordlists/english.js";

// A slug is "<nameplate>-<word>-<word>", as in magic-wormhole: the nameplate
// routes to a room, and the two words (2048 options each, ~22 bits) are the
// secret checked on join.

function randomInt(maxExclusive: number): number {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / maxExclusive) * maxExclusive;
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return buf[0] % maxExclusive;
}

export function randomWords(): string {
  return `${wordlist[randomInt(wordlist.length)]}-${wordlist[randomInt(wordlist.length)]}`;
}

/** Candidate nameplates, short first, widening as the short range fills. */
export function* nameplateCandidates(): Generator<string> {
  for (const [max, tries] of [[99, 4], [999, 4], [9999, 6], [99999, 6]] as const) {
    for (let i = 0; i < tries; i++) yield String(1 + randomInt(max));
  }
}

export function parseSlug(raw: string): { nameplate: string; words: string } | undefined {
  const parts = raw.trim().toLowerCase().split(/[\s\-_]+/).filter(Boolean);
  if (parts.length !== 3 || !/^\d{1,6}$/.test(parts[0])) return undefined;
  if (!parts.slice(1).every((w) => /^[a-z]+$/.test(w))) return undefined;
  return { nameplate: String(Number(parts[0])), words: `${parts[1]}-${parts[2]}` };
}

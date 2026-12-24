// Identity keys for GSTAT matters, ported from the cause-list tracker's
// register_store.py. Two rows that share any one key are the same matter.
//
// The rules here exist because of a real merge failure, so read before
// changing them. GSTAT's listing emails write an appeal number WITHOUT the
// bench code (APL/D537/2026) while the portal writes it WITH one
// (APL/D537/DEL/2026). The exact key never met its own matter, and every
// listing email created a nameless duplicate row.

export type GstatMatterFields = {
  bench?: string;
  caseNumbers?: string;
  filingNumber?: string;
  taskCode?: string;
};

const benchAliases: Array<[string, string[]]> = [
  // Principal Bench is NOT Delhi. Keeping them apart is the point of listing
  // it first: the longer phrase has to win before "delhi" is tested.
  ["DELHI (PB)", ["principal bench", "pb new delhi", "new delhi pb", "delhi pb", "principal"]],
  ["AHMEDABAD", ["ahmedabad", "ahd", "ahm", "gujarat"]],
  ["BENGALURU", ["bengaluru", "bangalore", "blr", "bng", "karnataka"]],
  ["BHOPAL", ["bhopal", "bhp", "madhya pradesh"]],
  ["CHENNAI", ["chennai", "che", "mas", "tamil nadu"]],
  ["CUTTACK", ["cuttack", "ctc", "odisha"]],
  ["DEHRADUN", ["dehradun", "dhr", "ddn", "uttarakhand"]],
  ["DELHI", ["delhi", "del"]],
  ["GHAZIABAD", ["ghaziabad", "gzb"]],
  ["GUWAHATI", ["guwahati", "ghy", "assam"]],
  ["GURUGRAM", ["gurugram", "gurgaon", "gur", "ggn", "haryana"]],
  ["HYDERABAD", ["hyderabad", "hyd", "telangana"]],
  ["JAIPUR", ["jaipur", "jpr"]],
  ["JODHPUR", ["jodhpur", "jdh"]],
  ["LUCKNOW", ["lucknow", "lck"]],
  ["MUMBAI", ["mumbai", "mum", "bom"]],
  ["PATNA", ["patna", "pat", "bihar"]],
  ["PRAYAGRAJ", ["prayagraj", "allahabad", "pry", "ald"]],
  ["KOLKATA", ["kolkata", "calcutta", "kol", "west bengal"]],
  ["SRINAGAR", ["srinagar", "sgr", "jammu and kashmir", "j&k"]],
  ["THANE", ["thane", "thn"]],
  ["VARANASI", ["varanasi", "vns"]],
  ["VIJAYAWADA", ["vijayawada", "vja", "andhra pradesh"]]
];

// A bare state name is not a bench. "Uttar Pradesh" could be Lucknow,
// Prayagraj or Varanasi, so it yields no key and nothing merges on it.
const ambiguousBenchWords = new Set(["uttar pradesh", "up", "rajasthan", "maharashtra", "india"]);

export function normalizeBench(value: string | undefined): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!text || ambiguousBenchWords.has(text)) {
    return "";
  }
  for (const [bench, aliases] of benchAliases) {
    for (const alias of aliases) {
      const pattern = new RegExp(`(^|[^a-z])${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z])`, "i");
      if (pattern.test(text)) {
        return bench;
      }
    }
  }
  return "";
}

/** APL/D537/DEL/2026 -> { serial: "D537", benchCode: "DEL", year: "2026" } */
function splitCaseNumber(value: string) {
  const parts = String(value ?? "")
    .toUpperCase()
    .replace(/\s+/g, "")
    .split("/")
    .filter(Boolean);
  if (parts.length < 3) {
    return null;
  }
  const year = parts[parts.length - 1];
  if (!/^\d{4}$/.test(year)) {
    return null;
  }
  // With four parts the third is the bench code; with three it is the email
  // form, which carries no bench at all.
  const benchCode = parts.length >= 4 ? parts[parts.length - 2] : "";
  const serial = parts[1];
  return { benchCode, prefix: parts[0], serial, year };
}

export function caseNumberAliases(value: string | undefined): string[] {
  return String(value ?? "")
    .split(";")
    .map((part) => part.replace(/\s+/g, "").toUpperCase())
    .filter(Boolean);
}

/**
 * Every key this matter can be found by. Order is not significant; any single
 * shared key means the same matter.
 */
export function identityKeys(fields: GstatMatterFields): Set<string> {
  const keys = new Set<string>();
  const rowBench = normalizeBench(fields.bench);

  const filing = String(fields.filingNumber ?? "").replace(/\D/g, "");
  if (filing.length >= 14) {
    keys.add(`F:${filing}`);
  }

  for (const alias of caseNumberAliases(fields.caseNumbers)) {
    const parsed = splitCaseNumber(alias);
    if (!parsed) {
      continue;
    }

    // A number without its bench code would match that serial at ANY bench
    // through the exact key, which defeats the bench guard, so it is never
    // stored as an exact key. The bench-aware key below handles that form.
    if (parsed.benchCode) {
      keys.add(`C:${alias}`);
    }

    // serial + year + bench, with the bench taken from the number itself when
    // it has one and from the row otherwise. No bench, no key: a Lucknow
    // APL/152 must never merge into a Delhi APL/152.
    const bench = parsed.benchCode ? normalizeBench(parsed.benchCode) : rowBench;
    if (bench) {
      keys.add(`CB:${parsed.prefix}|${parsed.serial}|${parsed.year}|${bench}`);
    }
  }

  // The WorkLine task code identifies a matter only while it has no GSTAT
  // number of its own; once it has one, the GSTAT keys are the stronger claim.
  const taskCode = String(fields.taskCode ?? "").trim();
  if (taskCode && !keys.size) {
    keys.add(`W:${taskCode.toUpperCase()}`);
  }

  return keys;
}

/** True when the two matters share at least one identity key. */
export function isSameMatter(left: GstatMatterFields, right: GstatMatterFields): boolean {
  const leftKeys = identityKeys(left);
  if (!leftKeys.size) {
    return false;
  }
  for (const key of identityKeys(right)) {
    if (leftKeys.has(key)) {
      return true;
    }
  }
  return false;
}

/** Which key matched, so a loose hit can never pass for an exact one. */
export function matchReason(left: GstatMatterFields, right: GstatMatterFields): string {
  const leftKeys = identityKeys(left);
  for (const key of identityKeys(right)) {
    if (!leftKeys.has(key)) {
      continue;
    }
    if (key.startsWith("F:")) return "filing number";
    if (key.startsWith("C:")) return "case number";
    if (key.startsWith("CB:")) return "case serial and bench";
    if (key.startsWith("W:")) return "WorkLine task code";
  }
  return "";
}

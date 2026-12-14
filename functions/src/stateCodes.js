/**
 * US state / Canadian province name -> 2-letter code. Used by the CEIPAL mapping (CLIENT_STATE) and
 * by the Systems entity rules' "State is" match (systemsEntityRules.js). Kept in its own file so
 * both can use it without requiring each other.
 */
const STATE_CODES = Object.freeze({
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO",
  Connecticut: "CT", Delaware: "DE", "District of Columbia": "DC", Florida: "FL", Georgia: "GA",
  Hawaii: "HI", Idaho: "ID", Illinois: "IL", Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY",
  Louisiana: "LA", Maine: "ME", Maryland: "MD", Massachusetts: "MA", Michigan: "MI", Minnesota: "MN",
  Mississippi: "MS", Missouri: "MO", Montana: "MT", Nebraska: "NE", Nevada: "NV",
  "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
  "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR",
  Pennsylvania: "PA", "Puerto Rico": "PR", "Rhode Island": "RI", "South Carolina": "SC",
  "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT", Vermont: "VT", Virginia: "VA",
  Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY",
  Ontario: "ON", Alberta: "AB", Quebec: "QC", "British Columbia": "BC", Manitoba: "MB",
  Saskatchewan: "SK", "Nova Scotia": "NS", "New Brunswick": "NB",
  "Newfoundland and Labrador": "NL", "Prince Edward Island": "PE",
});

const STATE_CODE_SET = new Set(Object.values(STATE_CODES));
const NAME_TO_CODE = new Map(Object.entries(STATE_CODES).map(([name, code]) => [name.toLowerCase(), code]));
// Longest names first, so "West Virginia" is tried before "Virginia" and "Arkansas" before "Kansas".
const NAMES_LONGEST_FIRST = [...NAME_TO_CODE.keys()].sort((a, b) => b.length - a.length);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The state / province code in a free-text location, or null. Stored values are messy on the run
 * rate ("NJ(Remote)", "Remote (CA)", "Calgary, AB", "Tx", "Toronto, Ontario"), so:
 *   1. the whole value is a name or a 2-letter code (any case) -> that code;
 *   2. a 2-letter token written in CAPITALS that is a known code ("NJ" in "NJ(Remote)"); lower-case
 *      words like "in" / "or" never count;
 *   3. a full name inside the text, as a whole word.
 * Anything else ("Remote", "Qatar", "US(Remote)") -> null.
 */
function stateCodeFromText(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/\s+/g, " ");
  if (s === "") return null;
  const whole = s.toLowerCase();
  if (NAME_TO_CODE.has(whole)) return NAME_TO_CODE.get(whole);
  if (/^[a-z]{2}$/i.test(s) && STATE_CODE_SET.has(s.toUpperCase())) return s.toUpperCase();
  for (const token of s.split(/[^A-Za-z]+/)) {
    if (token.length === 2 && token === token.toUpperCase() && STATE_CODE_SET.has(token)) return token;
  }
  for (const name of NAMES_LONGEST_FIRST) {
    if (new RegExp(`\\b${escapeRe(name)}\\b`, "i").test(s)) return NAME_TO_CODE.get(name);
  }
  return null;
}

module.exports = { STATE_CODES, STATE_CODE_SET, stateCodeFromText };

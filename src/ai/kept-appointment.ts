/**
 * "Cancel Tuesday, but keep Monday": the part about an appointment the customer wants to keep never says which one to cancel or move.
 * It only removes words from what may select an appointment. When too little is left, nothing is selected and the customer is asked again.
 */
const KEEPS = new RegExp([
  String.raw`\b(?:keep|keeping|leave)\b|\b(?:do not|don't|dont|not) (?:cancel|move|change)\b`,
  String.raw`\b(?:behåll|behålla|behåller)\b|\blåt\b.*\b(?:vara|stå|ligga)\b|(?<!\p{L})(?:avboka|flytta|ändra) inte\b|\binte (?:avboka|flytta|ändra)\b|\b(?:ska|får) (?:vara|stå|ligga) kvar\b`,
  String.raw`\b(?:behalten|behalte|bleibt|bleiben)\b|\blass(?:en|e)?\b.*\b(?:bestehen|stehen)\b|\bnicht (?:absagen|stornieren|verschieben|ändern)\b`,
  String.raw`\b(?:mantén|manten|mantenga|mantener|conserva|conserve|conservar|deja|dejar|deje)\b|\bno (?:canceles|cancele|cancelar|anules|anule|muevas|mueva|cambies|cambie)\b`,
  String.raw`بمونه|بماند|بمونن|نگه ?(?:دار|می ?دارم)|نگهش|حفظ|سر جاش|(?:لغو|کنسل|جابجا|عوض) نکن|تغییر نده`,
  String.raw`(?<!\p{L})[وف]?(?:ابق|ابقی|احتفظ|اترک|اترکی|یبقی)(?!\p{L})|لا (?:تلغ|تلغی|تغیر|تنقل)(?!\p{L})`,
].join('|'), 'iu');
/** "I can't keep the Tuesday one" is a reason to cancel it. */
const CANNOT_KEEP = new RegExp([
  String.raw`\b(?:can't|cant|cannot|can not|won't|unable to|not able to)\b`, String.raw`\bkan (?:\p{L}+ )?inte\b`, String.raw`\bkann\b.*\bnicht\b`, String.raw`\bno (?:puedo|podré)\b`,
  String.raw`نمی ?(?:تونم|توانم|شه|شود)`, String.raw`لا (?:استطیع|یمکننی|اقدر)`,
].join('|'), 'iu');
const fold = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[’‘]/gu, "'").replace(/[\u064B-\u065F\u0670]/gu, '').replace(/[أإآ]/gu, 'ا').replace(/[يى]/gu, 'ی')
  .replace(/ك/gu, 'ک').replace(/[\u200c\s]+/gu, ' ');
/** Clause ends, and joining words that can start a second wish. A dot or colon inside a time or date is not a clause end. */
const CLAUSE = /[,;،؛!\n]+|[.:](?!\d)|(?<!\p{L})(?:but|and|men|och|aber|und|pero|y|ولی|اما|و|لكن|ولكن)(?!\p{L})|\s(?=[وف][أاإآ]?(?:بق|لغ|حتفظ|ترك|نقل)\p{L}*)/giu;

export function withoutKeptAppointments(text: string): string {
  // Combining marks would split an Arabic clause word from its neighbours.
  const raw = text.normalize('NFC').replace(/[\u064B-\u065F\u0670]/gu, '');
  const clauses: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const match of raw.matchAll(CLAUSE)) { clauses.push({ start, end: match.index }); start = match.index + match[0].length; }
  clauses.push({ start, end: raw.length });
  const kept = clauses.filter(({ start, end }) => { const clause = fold(raw.slice(start, end)); return KEEPS.test(clause) && !CANNOT_KEEP.test(clause); });
  if (!kept.length) return text;
  // Everything outside the kept clauses stays exactly as written, so times and dates still read the same.
  let rest = '', from = 0;
  for (const clause of kept) { rest += `${raw.slice(from, clause.start)} `; from = clause.end; }
  return (rest + raw.slice(from)).replace(/^[\s,;.،؛]+|[\s,;.،؛]+$/gu, '').trim();
}

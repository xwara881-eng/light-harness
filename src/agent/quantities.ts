const SCALE = new Map<string, number>([
  ["k", 3], ["thousand", 3], ["тыс", 3], ["тысяч", 3],
  ["m", 6], ["million", 6], ["млн", 6], ["миллион", 6],
  ["b", 9], ["bn", 9], ["billion", 9], ["млрд", 9], ["миллиард", 9],
  ["trillion", 12], ["трлн", 12], ["триллион", 12],
]);

const UNITS = new Map<string, string>([
  ["%", "%"], ["percent", "%"], ["процент", "%"],
  ["pp", "pp"], ["percentagepoint", "pp"], ["percentagepoints", "pp"], ["пп", "pp"],
  ["процентныйпункт", "pp"], ["процентныхпункта", "pp"], ["процентныхпунктов", "pp"],
  ["€", "EUR"], ["eur", "EUR"], ["евро", "EUR"],
  ["$", "USD"], ["usd", "USD"], ["доллар", "USD"], ["dollar", "USD"],
  ["₽", "RUB"], ["rub", "RUB"], ["руб", "RUB"], ["рубль", "RUB"], ["рубля", "RUB"], ["рублей", "RUB"],
  ["gb", "GB"], ["гб", "GB"], ["mb", "MB"], ["мб", "MB"],
  ["kg", "kg"], ["кг", "kg"], ["km", "km"], ["км", "km"], ["ms", "ms"], ["мс", "ms"],
  ["gw", "GW"], ["гвт", "GW"], ["mw", "MW"], ["мвт", "MW"], ["kwh", "kWh"], ["квт·ч", "kWh"],
]);

const horizontal = String.raw`[ \u00a0\u202f]*`;
const scales = String.raw`(?:три|ми)ллион(?:а|ов)?|миллиард(?:а|ов)?|тысяч(?:а|и)?|trillion|billion|million|thousand|трлн|млрд|млн|тыс|bn|[kmb]`;
const units = [
  String.raw`percentage points?|процентн(?:ый пункт|ых пункт(?:а|ов))|percent|процент(?:а|ов)?|п\.?[ \u00a0]*п\.?|pp`,
  String.raw`[€$₽%]|eur|usd|rub|доллар(?:а|ов)?|dollars?|евро|руб(?:ль|ля|лей|\.)?`,
  "g[bw]|m[bws]|kg|km|kwh|гб|гвт|мвт|мб|мс|кг|км|квт·ч",
].join("|");
const QUANTITY = new RegExp([
  String.raw`(?<![\p{L}\d.,])(?:(?<date>(?:19|20)\d{2}-\d{2}-\d{2})|(?<sign>[+−-])?(?:(?<currency>[$€₽])${horizontal})?`,
  String.raw`(?<number>(?:\d{1,3}(?:[ \u00a0\u202f’']\d{3})+|\d+)(?:[.,]\d+)*)(?:[eE](?<exponent>[+−-]?\d{1,3}))?`,
  String.raw`(?:${horizontal}(?<scale>${scales})(?![\p{L}\d])\.?(?=[\s$€₽%]|$|[.,;:!?]))?`,
  String.raw`(?:${horizontal}(?<unit>${units}))?)(?![\p{L}\d]|[.,]\d)`,
].join(""), "giu");

function normalizedNumber(input: string, cyrillic: boolean): [string, number] | undefined {
  const raw = input.replace(/[ \u00a0\u202f’']/g, "");
  const dot = raw.lastIndexOf(".");
  const comma = raw.lastIndexOf(",");
  const grouped = /^[1-9]\d{0,2}(?:([.,])\d{3})(?:\1\d{3})*$/.test(raw);
  if (grouped && ((!cyrillic && comma >= 0) || raw.split(/[.,]/).length > 2)) return [raw.replace(/[.,]/g, ""), 0];
  const decimal = Math.max(dot, comma);
  const integer = raw.slice(0, decimal < 0 ? undefined : decimal);
  if (/[.,]/.test(integer) && !/^\d{1,3}(?:([.,])\d{3})(?:\1\d{3})*$/.test(integer)) return undefined;
  return [raw.replace(/[.,]/g, ""), decimal < 0 ? 0 : decimal + 1 - raw.length];
}

export function quantities(text: string): Map<string, string> {
  const cleaned = text.replace(/https?:\/\/[^\s<>\]"')]+/gi, "")
    .replace(/^\s*\d+[.)]\s+|\[(?:с\.\s+)?\d+\]/gmu, "")
    .replace(/^(?:Источник|Запрошенный URL|Проверка на|Дата по данным поисковика):? .*/gm, "");
  const found = new Map<string, string>();
  for (const match of cleaned.matchAll(QUANTITY)) {
    const { date, sign, currency, number, exponent, scale, unit } = match.groups!;
    if (date) { found.set(date, date); continue; }
    if (!number) continue;
    const index = match.index ?? 0;
    const vicinity = cleaned.slice(Math.max(0, index - 48), index + match[0].length + 48);
    const normalized = normalizedNumber(number, /\p{Script=Cyrillic}/u.test(vicinity));
    if (!normalized) continue;
    const [digits, decimal] = normalized;
    const trimmed = digits.replace(/^0+/, "");
    const coefficient = trimmed.replace(/0+$/, "");
    const magnitude = scale?.toLowerCase().replace(/^(триллион|миллиард|миллион|тысяч)(?:а|ов|и)$/, "$1");
    const power = decimal + Number(exponent?.replace("−", "-") ?? 0) + (SCALE.get(magnitude ?? "") ?? 0)
      + trimmed.length - coefficient.length;
    const normalizedUnit = (currency ?? unit ?? "").toLowerCase().replace(/[\s.]/g, "")
      .replace(/^(percent|dollar)s$/, "$1").replace(/^(процент|доллар)(?:а|ов)$/, "$1");
    const kind = UNITS.get(normalizedUnit) ?? normalizedUnit;
    const value = coefficient ? `${sign === "-" || sign === "−" ? "-" : ""}${coefficient}e${power}` : "0";
    const label = match[0].trim().replace(/^\+/, "").replace("−", "-");
    found.set(`${value}:${kind}`, kind === "%" ? `${label.replace(/\s*(?:%|percent|процент(?:ов|а)?)$/iu, "").replace(",", ".")}%` : label);
  }
  return found;
}

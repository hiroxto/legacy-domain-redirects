import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";

const WORKER_NAME = "legacy-domain-redirects";
const DAY_MS = 24 * 60 * 60 * 1000;
// Workers Logsの最大保存期間。https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits
const RETENTION_DAYS = 7;
const EVENT_LIMIT = 500;

const CATEGORIES = [
  "検証済みbot",
  "botを名乗る",
  "脆弱性などの探索",
  "自動アクセスと推定",
  "判別不能",
] as const;

type Category = (typeof CATEGORIES)[number];

interface LogEvent {
  $workers: {
    event: {
      path: string;
      request: {
        headers: Record<string, string | undefined>;
        cf: { asn?: number; verifiedBotCategory?: string };
      };
    };
  };
}

const BOT_USER_AGENT =
  /bot\b|bot\/|crawl|spider|externalhit|webindexer|inspect|scan|python|curl|wget|go-http|okhttp|axios|node|java\/|libwww|httpx|aiohttp|headless|kestrel|forestengine|googleassociation|nemesiis|survey|nook browser|compatible;(?! msie)/i;

const PROBE_PATH =
  /\.env|\/env\b|actuator|\.git|\.vscode|wp-|\.php|phpinfo|credential|service-account|firebase|gcp|google-key|\/sa\.json|key(file)?\.json|litellm|\.ya?ml|debug|server-status|cgi-bin|\/admin|config|\.sql|\.bak|\.zip|\.log|\.aws|\.ssh|secret|\/uploads\/?$|\/files?\/?$|\/images\/?$|\/info$/i;

// データセンター、クラウド、VPNの事業者のAS番号
const HOSTING_ASNS = new Set([
  9009, // M247
  14061, // DigitalOcean
  14618, // Amazon
  16509, // Amazon
  21859, // VPN Consumer
  31898, // Oracle
  36352, // RackNerd
  43180, // Virtual Systems
  45090, // Tencent Cloud
  45102, // Alibaba Cloud
  47890, // TECHOFF SRV
  48090, // TECHOFF SRV
  49581, // Tube-Hosting
  58215, // DEDIK SERVICES
  60068, // Datacamp
  132203, // Tencent Cloud
  197170, // TechTies
  197769, // Internet
  207990, // HostRoyale
  212238, // Datacamp
  218785, // TC DATACENTER
  264617, // Global Business Consulting
  396982, // Google Cloud
]);

const execFileAsync = promisify(execFile);

// from以上、to未満のログを取得する
const fetchEvents = async (from: number, to: number): Promise<LogEvent[]> => {
  const { stdout } = await execFileAsync(
    "npx",
    [
      "cf", "o11y", "telemetry", "query",
      "--query-id", "aggregate-bot-access",
      "--preview",
      "--view", "events",
      "--limit", String(EVENT_LIMIT),
      // APIはtimeframe-fromとtimeframe-toのどちらも、ちょうどその時刻のログを結果に含めない
      "--timeframe-from", String(from - 1),
      "--timeframe-to", String(to),
      "--parameters-filters",
      JSON.stringify([{ key: "$metadata.service", operation: "eq", type: "string", value: WORKER_NAME }]),
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const { events } = (JSON.parse(stdout) as { events: { events: LogEvent[] } }).events;

  if (events.length < EVENT_LIMIT) {
    return events;
  }

  // $metadata.idは重複することがあり、offsetによるページ送りでは取りこぼすおそれがあるため、期間を分割する
  const middle = Math.floor((from + to) / 2);
  const halves = await Promise.all([fetchEvents(from, middle), fetchEvents(middle, to)]);

  return halves.flat();
};

const fetchEventsByDay = async (from: number, to: number): Promise<LogEvent[]> => {
  const days: Promise<LogEvent[]>[] = [];
  for (let start = from; start < to; start += DAY_MS) {
    days.push(fetchEvents(start, Math.min(start + DAY_MS, to)));
  }

  return (await Promise.all(days)).flat();
};

const classify = ({ $workers: { event } }: LogEvent, probeIps: Set<string | undefined>): Category => {
  const { headers, cf } = event.request;
  const userAgent = headers["user-agent"];

  if (cf.verifiedBotCategory) {
    return "検証済みbot";
  }
  if (!userAgent || BOT_USER_AGENT.test(userAgent)) {
    return "botを名乗る";
  }
  if (probeIps.has(headers["cf-connecting-ip"])) {
    return "脆弱性などの探索";
  }
  // 主要なブラウザーはHTTPSのリクエストにsec-fetch-modeを付ける
  if (!headers["sec-fetch-mode"] || (cf.asn !== undefined && HOSTING_ASNS.has(cf.asn))) {
    return "自動アクセスと推定";
  }

  return "判別不能";
};

const formatRow = (label: string, categories: Category[]): string => {
  const counts = CATEGORIES.map((category) => categories.filter((c) => c === category).length);
  const botCount = categories.filter((category) => category !== "判別不能").length;
  const botRate = categories.length === 0 ? "-" : `${((botCount / categories.length) * 100).toFixed(1)}%`;

  return `| ${[label, categories.length, ...counts, botRate].join(" | ")} |`;
};

const { values } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
  },
});
const to = values.to ? Date.parse(values.to) : Date.now();
const from = values.from ? Date.parse(values.from) : to - RETENTION_DAYS * DAY_MS;
console.log(`集計期間: ${new Date(from).toISOString()} 〜 ${new Date(to).toISOString()}\n`);

const events = await fetchEventsByDay(from, to);
const probeIps = new Set(
  events
    .filter(({ $workers: { event } }) => PROBE_PATH.test(event.path))
    .map(({ $workers: { event } }) => event.request.headers["cf-connecting-ip"]),
);
const categoriesByHost = new Map<string, Category[]>();
for (const event of events) {
  // Hostヘッダには:8443のようなポート番号が付くことがある
  const host = (event.$workers.event.request.headers.host ?? "").split(":")[0];
  const categories = categoriesByHost.get(host) ?? [];
  categories.push(classify(event, probeIps));
  categoriesByHost.set(host, categories);
}

console.log(`| ドメイン | 総数 | ${CATEGORIES.join(" | ")} | botの割合 |`);
console.log(`| --- |${" ---: |".repeat(CATEGORIES.length + 2)}`);
for (const [host, categories] of [...categoriesByHost].sort(([, a], [, b]) => b.length - a.length)) {
  console.log(formatRow(host, categories));
}
console.log(formatRow("合計", [...categoriesByHost.values()].flat()));

/**
 * The navigation: one group per section of `sections.ts` (Guides, API
 * reference, Compatibility — the header's three links). Each page shows only
 * its section's group, lifted one level (`routeData.ts`), so these labels are
 * never rendered. A page appears exactly once.
 *
 * `scripts/docs/check.ts` (b) imports this module: it fails when a hub page
 * or reference page is missing or in the wrong section, when a link appears
 * twice, or when a header link isn't in its section.
 *
 * The groups inside a section open by default (`routeData.ts`); their own
 * subgroups (Cloud → Website in the reference) stay collapsed unless they
 * hold the current page. Prev/next stay within a section.
 */
import referenceSidebar from "./generated/reference-sidebar.json" with { type: "json" };

type Item =
  | { label: string; link: string }
  | { label: string; collapsed?: boolean; items: Item[] }
  | { autogenerate: { directory: string } };

const group = (label: string, items: Item[]): Item => ({ label, collapsed: true, items });

export const guides: Item[] = [
  group("Get started", [
    { label: "Overview", link: "/" },
    { label: "What is Better Stack?", link: "/what-is-better-stack/" },
    { label: "Setup", link: "/setup/" },
  ]),
  group("Tutorial", [{ autogenerate: { directory: "tutorial" } }]),
  group("Accounts & access", [{ label: "Teams, tokens & zones", link: "/teams-and-tokens/" }]),
  group("Compute", [
    { label: "Servers", link: "/compute/servers/" },
    { label: "Services", link: "/compute/services/" },
    { label: "Kubernetes", link: "/compute/kubernetes/" },
  ]),
  group("Data", [
    { label: "Volumes", link: "/data/volumes/" },
    { label: "Managed databases", link: "/data/databases/" },
    { label: "Object cache", link: "/data/object-cache/" },
  ]),
  group("Networking", [
    { label: "Networks, firewalls & load balancers", link: "/networking/" },
    { label: "DNS", link: "/networking/dns/" },
  ]),
  group("Frontend", [{ label: "Websites", link: "/frontend/websites/" }]),
  group("Monitoring", [
    { label: "Monitors", link: "/monitoring/monitors/" },
    { label: "Heartbeats", link: "/monitoring/heartbeats/" },
    { label: "Status pages", link: "/monitoring/status-pages/" },
  ]),
  group("On-call & incidents", [
    { label: "On-call schedules", link: "/on-call/schedules/" },
    { label: "Escalation policies", link: "/on-call/escalation-policies/" },
    { label: "Severities & metadata", link: "/on-call/severities/" },
    { label: "Integrations", link: "/on-call/integrations/" },
  ]),
  group("Telemetry", [
    { label: "Sources & ingest", link: "/telemetry/sources/" },
    { label: "Collectors", link: "/telemetry/collectors/" },
    { label: "Dashboards", link: "/telemetry/dashboards/" },
    { label: "Alerts", link: "/telemetry/alerts/" },
  ]),
  group("Error tracking", [
    { label: "Applications", link: "/errors/applications/" },
    { label: "Releases & integrations", link: "/errors/releases/" },
  ]),
  group("Account", [{ label: "Teams & members", link: "/account/teams/" }]),
  group("Observability", [{ label: "Watching your services", link: "/observability/services/" }]),
];

export const sidebar: Item[] = [
  { label: "Guides", items: guides },
  {
    label: "API reference",
    items: [{ label: "Overview", link: "/reference/" }, ...(referenceSidebar as Item[])],
  },
  {
    label: "Compatibility",
    items: [
      { label: "Overview", link: "/compatibility/" },
      group("Status per namespace", [
        { label: "Incidents", link: "/compatibility/incidents/" },
        { label: "Telemetry", link: "/compatibility/telemetry/" },
        { label: "Errors", link: "/compatibility/errors/" },
        { label: "Cloud", link: "/compatibility/cloud/" },
        { label: "Account", link: "/compatibility/account/" },
      ]),
    ],
  },
];

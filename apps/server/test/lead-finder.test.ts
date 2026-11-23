import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.ts";
import type { App } from "../src/app.ts";
import { testApp } from "./helpers.ts";

/**
 * The importable "lead finder" workflows in docs/lead-finder: they import and
 * validate, and run end to end against a fake Google Places server, keeping
 * only businesses without a real website and de-duplicating on reruns.
 */
const dir = join(dirname(fileURLToPath(import.meta.url)), "../../../docs/lead-finder");
const load = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8"));

let app: App;
let base = "";
let fake: Server;
let fakeUrl = "";
let cookie = "";
let csrf = "";

async function req(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (csrf && method !== "GET") headers["x-csrf-token"] = csrf;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = res.headers.get("set-cookie");
  if (sc) cookie = sc.split(";")[0]!;
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

const PLACES = [
  { id: "p1", displayName: { text: "No Site Plumbing" }, formattedAddress: "1 A St, Chennai", nationalPhoneNumber: "044 1111", googleMapsUri: "https://maps.example/p1" },
  { id: "p2", displayName: { text: "Has Site Plumbing" }, formattedAddress: "2 B St, Chennai", nationalPhoneNumber: "044 2222", websiteUri: "https://hassite.example", googleMapsUri: "https://maps.example/p2" },
  { id: "p3", displayName: { text: "Facebook Only Plumbing" }, formattedAddress: "3 C St, Chennai", websiteUri: "https://www.facebook.com/fbonly", googleMapsUri: "https://maps.example/p3" },
];

beforeAll(async () => {
  fake = createServer((rq, rs) => {
    let raw = "";
    rq.on("data", (c) => (raw += c));
    rq.on("end", () => {
      rs.setHeader("content-type", "application/json");
      if (rq.headers["x-goog-api-key"] !== "test-key") {
        rs.statusCode = 403;
        return rs.end(JSON.stringify({ error: { message: "bad key" } }));
      }
      rs.end(JSON.stringify({ places: PLACES }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  app = await testApp([`127.0.0.1:${(fake.address() as { port: number }).port}`]);
  const server = await buildServer(app.ctx);
  await server.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => fake.close(() => r()));
  await app.close();
});

describe("lead finder workflows", () => {
  it("import, validate, run and de-duplicate", async () => {
    const reg = await req("POST", "/api/auth/register", { email: "lead@example.com", name: "Lead", password: "correct horse battery staple" });
    csrf = reg.json.csrfToken;

    const table = (
      await req("POST", "/api/tables", {
        name: "Prospects",
        columns: ["place_id", "name", "phone", "address", "maps_url", "city", "category"].map((c) => ({ name: c, type: "text" })),
      })
    ).json;
    expect(table.id).toBeTruthy();
    const key = (await req("POST", "/api/credentials", { name: "Google Places", type: "http_auth", data: { authType: "header", headerName: "X-Goog-Api-Key", headerValue: "test-key" } })).json;
    expect(key.id).toBeTruthy();

    // 1. Helper workflow: import, pick the table, publish.
    const helper = (await req("POST", "/api/workflows/import", load("1-save-prospect.json"))).json;
    expect(helper.id).toBeTruthy();
    const helperDef = (await req("GET", `/api/workflows/${helper.id}`)).json.draft_definition;
    helperDef.nodes.find((n: any) => n.id === "save").config.tableId = table.id;
    expect((await req("PUT", `/api/workflows/${helper.id}`, { definition: helperDef })).json.validation.valid).toBe(true);
    expect((await req("POST", `/api/workflows/${helper.id}/publish`, { note: "v1" })).status).toBe(200);

    // 2. Finder: import, point at the fake API, pick the key and the helper.
    const finder = (await req("POST", "/api/workflows/import", load("2-find-leads-without-website.json"))).json;
    const def = (await req("GET", `/api/workflows/${finder.id}`)).json.draft_definition;
    const search = def.nodes.find((n: any) => n.id === "search");
    search.config.url = `${fakeUrl}/v1/places:searchText`;
    search.credentialId = key.id;
    def.nodes.find((n: any) => n.id === "loop").config.workflowId = helper.id;
    const saved = await req("PUT", `/api/workflows/${finder.id}`, { definition: def });
    expect(saved.json.validation.valid, JSON.stringify(saved.json.validation)).toBe(true);

    expect((await req("POST", `/api/workflows/${finder.id}/publish`, { note: "v1" })).status).toBe(200);

    // 3. Run it for real (no mocks), twice.
    for (let i = 0; i < 2; i++) {
      const run = await req("POST", `/api/workflows/${finder.id}/run`, { payload: {}, mode: "manual", useMocks: false });
      expect(run.status, JSON.stringify(run.json)).toBeLessThan(300);
      const id = run.json.executionId ?? run.json.id;
      let status = "";
      for (let t = 0; t < 60 && !["succeeded", "failed"].includes(status); t++) {
        await new Promise((r) => setTimeout(r, 200));
        await app.worker.drain();
        status = (await req("GET", `/api/executions/${id}`)).json.status;
      }
      expect(status).toBe("succeeded");
    }

    const rows = (await req("GET", `/api/tables/${table.id}/rows?limit=50`)).json;
    const names = (rows.rows ?? rows.items ?? rows).map((r: any) => (r.data ?? r).name).sort();
    expect(names).toEqual(["Facebook Only Plumbing", "No Site Plumbing"]);
  });
});

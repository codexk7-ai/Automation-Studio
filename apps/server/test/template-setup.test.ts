import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { buildServer } from "../src/api/server.ts";
import type { App } from "../src/app.ts";
import { testApp } from "./helpers.ts";

/**
 * One-step template setup: pick a template, type the keys and settings, and it is
 * created, connected and published. Includes the Google Places lead finder run
 * against a fake Places server, and the production guards for simulated services.
 */
let app: App;
let base = "";
let fake: Server;
let cookie = "";
let csrf = "";
let placesCalls = 0;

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

async function waitForRun(id: string) {
  let status = "";
  let execution: any;
  for (let t = 0; t < 80 && !["succeeded", "failed"].includes(status); t++) {
    await app.worker.drain();
    execution = (await req("GET", `/api/executions/${id}`)).json;
    status = execution.status;
    if (!["succeeded", "failed"].includes(status)) await new Promise((r) => setTimeout(r, 100));
  }
  return execution;
}

beforeAll(async () => {
  fake = createServer((rq, rs) => {
    rq.resume();
    rq.on("end", () => {
      placesCalls++;
      rs.setHeader("content-type", "application/json");
      if (rq.headers["x-goog-api-key"] !== "places-key-123") {
        rs.statusCode = 403;
        return rs.end(JSON.stringify({ error: { message: "bad key" } }));
      }
      rs.end(JSON.stringify({ places: PLACES }));
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  const fakePort = (fake.address() as { port: number }).port;
  app = await testApp([`127.0.0.1:${fakePort}`]);
  // Send the Places call to the fake server instead of Google.
  (app.ctx as { fetch: unknown }).fetch = (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.hostname === "places.googleapis.com") return fetch(`http://127.0.0.1:${fakePort}${u.pathname}`, init);
    return fetch(url, init);
  };
  const server = await buildServer(app.ctx);
  await server.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
  const reg = await req("POST", "/api/auth/register", { email: "setup@example.com", name: "Setup", password: "correct horse battery staple" });
  csrf = reg.json.csrfToken;
});

afterAll(async () => {
  await new Promise<void>((r) => fake.close(() => r()));
  await app.close();
});

describe("template setup wizard API", () => {
  it("lists what each template needs", async () => {
    const list = (await req("GET", "/api/templates")).json as any[];
    const leads = list.find((t) => t.id === "local-leads-no-website");
    expect(leads.requires.map((r: any) => r.preset)).toEqual(["google_places"]);
    expect(leads.requires[0].fields.map((f: any) => f.key)).toEqual(["apiKey"]);
    expect(leads.inputs.map((i: any) => i.key)).toEqual(["category", "city", "runs"]);
    const intake = list.find((t) => t.id === "lead-intake-qualification");
    expect(intake.requires.map((r: any) => r.preset)).toEqual(["ai", "smtp"]);
  });

  it("refuses to publish without the required key, and says what is missing", async () => {
    const r = await req("POST", "/api/templates/local-leads-no-website/instantiate", { publish: true });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/Google Places/);
    const empty = await req("POST", "/api/templates/local-leads-no-website/instantiate", { publish: true, connections: { google_places: { values: { apiKey: "" } } } });
    expect(empty.status).toBe(400);
    expect(empty.json.error.message).toMatch(/API key/);
  });

  it("creates, connects, publishes and runs the lead finder with one key", async () => {
    const r = await req("POST", "/api/templates/local-leads-no-website/instantiate", {
      publish: true,
      inputs: { category: "plumber", city: "Chennai" },
      connections: { google_places: { values: { apiKey: "places-key-123" } } },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.published).toBe(true);
    expect(r.json.manualRun).toBe(true);
    expect(r.json.helpers).toHaveLength(1);
    expect(r.json.resources.connections[0]).toMatchObject({ created: true, preset: "google_places" });
    // The key is stored encrypted and never returned.
    expect(JSON.stringify(r.json)).not.toContain("places-key-123");
    const conns = (await req("GET", "/api/credentials")).json;
    expect(JSON.stringify(conns)).not.toContain("places-key-123");

    // Run it for real (no mocks) using the single "Run now" call.
    const run = await req("POST", `/api/workflows/${r.json.workflow.id}/run`, { mode: "manual", useMocks: false });
    expect(run.status, JSON.stringify(run.json)).toBeLessThan(300);
    const exec = await waitForRun(run.json.executionId ?? run.json.id);
    expect(exec.status, JSON.stringify(exec.error)).toBe("succeeded");

    const table = (await req("GET", "/api/tables")).json.find((t: any) => t.name === "Prospects");
    const rows = (await req("GET", `/api/tables/${table.id}/rows?limit=50`)).json;
    const list = (rows.rows ?? rows.items ?? rows).map((x: any) => x.data ?? x);
    expect(list.map((x: any) => x.name).sort()).toEqual(["Facebook Only Plumbing", "No Site Plumbing"]);
    expect(list.find((x: any) => x.name === "No Site Plumbing")).toMatchObject({ phone: "044 1111", city: "Chennai", category: "plumber", maps_url: "https://maps.example/p1" });
  });

  it("reinstalling for another city reuses the helper, table and key and never duplicates rows", async () => {
    const before = (await req("GET", "/api/workflows")).json.items.filter((w: any) => w.name.startsWith("Save prospect")).length;
    const list = (await req("GET", "/api/credentials")).json;
    const saved = list.find((c: any) => c.type === "http_auth");
    const r = await req("POST", "/api/templates/local-leads-no-website/instantiate", {
      publish: true,
      name: "Leads: salons in Adyar",
      inputs: { category: "salon", city: "Adyar" },
      connections: { google_places: { existingId: saved.id } },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.resources.connections[0]).toMatchObject({ created: false, id: saved.id });
    const after = (await req("GET", "/api/workflows")).json.items.filter((w: any) => w.name.startsWith("Save prospect")).length;
    expect(after).toBe(before);

    const run = await req("POST", `/api/workflows/${r.json.workflow.id}/run`, { mode: "manual", useMocks: false });
    const exec = await waitForRun(run.json.executionId ?? run.json.id);
    expect(exec.status).toBe("succeeded");
    const table = (await req("GET", "/api/tables")).json.find((t: any) => t.name === "Prospects");
    const rows = (await req("GET", `/api/tables/${table.id}/rows?limit=50`)).json;
    expect((rows.rows ?? rows.items ?? rows).length).toBe(2); // same Google places: updated, not duplicated
  });

  it("attaches the AI and email connections to the right steps and publishes the lead intake template", async () => {
    const noKey = await req("POST", "/api/templates/lead-intake-qualification/instantiate", { publish: true });
    expect(noKey.status).toBe(400);
    const r = await req("POST", "/api/templates/lead-intake-qualification/instantiate", {
      publish: true,
      connections: {
        ai: { values: { provider: "anthropic", apiKey: "sk-ant-test-key" } },
        smtp: { values: { host: "smtp.example.test", port: "587", username: "me", password: "pw", from: "Me <me@example.test>" } },
      },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.published).toBe(true);
    const def = (await req("GET", `/api/workflows/${r.json.workflow.id}`)).json.draft_definition;
    const ids = Object.fromEntries(r.json.resources.connections.map((c: any) => [c.preset, c.id]));
    for (const n of def.nodes) {
      if (n.type.startsWith("ai.")) expect(n.credentialId, n.id).toBe(ids.ai);
      if (n.type === "email.send") expect(n.credentialId, n.id).toBe(ids.smtp);
    }
    expect(JSON.stringify(r.json)).not.toContain("sk-ant-test-key");
    // A second live copy would double-react to the same form, so it is refused.
    const again = await req("POST", "/api/templates/lead-intake-qualification/instantiate", { publish: true, connections: { ai: { existingId: ids.ai }, smtp: { existingId: ids.smtp } } });
    expect(again.status).toBe(400);
    expect(again.json.error.message).toMatch(/already running/);
  });

  it("requires the settings a template asks for", async () => {
    const r = await req("POST", "/api/templates/daily-report/instantiate", { connections: { smtp: { skip: true } } });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/Send to/);
    const draft = await req("POST", "/api/templates/daily-report/instantiate", { inputs: { notifyEmail: "boss@company.test" }, connections: { smtp: { skip: true } } });
    expect(draft.status).toBe(200);
    expect(draft.json.published).toBe(false);
    expect(JSON.stringify(draft.json.workflow.draft_definition)).toContain("boss@company.test");
  });
});

describe("production guards", () => {
  it("fails a live AI step without a connection, and a live email without SMTP, instead of faking success", async () => {
    app.ctx.config.allowSimulated = false;
    try {
      const wf = (
        await req("POST", "/api/workflows", {
          name: "Guard check",
          definition: {
            schemaVersion: 1,
            nodes: [
              { id: "trigger", type: "trigger.manual", name: "Start", config: {}, position: { x: 0, y: 0 } },
              { id: "ai", type: "ai.generate", name: "Write", config: { prompt: "Say hi" }, position: { x: 0, y: 100 } },
            ],
            edges: [{ id: "e1", source: "trigger", target: "ai" }],
          },
        })
      ).json;
      expect((await req("POST", `/api/workflows/${wf.id}/publish`, {})).status).toBe(200);
      const run = await req("POST", `/api/workflows/${wf.id}/run`, { mode: "manual", useMocks: false });
      const exec = await waitForRun(run.json.executionId ?? run.json.id);
      expect(exec.status).toBe("failed");
      expect(JSON.stringify(exec)).toMatch(/No AI model is connected/);

      const mail = (
        await req("POST", "/api/workflows", {
          name: "Mail guard",
          definition: {
            schemaVersion: 1,
            nodes: [
              { id: "trigger", type: "trigger.manual", name: "Start", config: {}, position: { x: 0, y: 0 } },
              { id: "mail", type: "email.send", name: "Send", config: { to: "a@b.test", subject: "Hi", body: "Hi" }, position: { x: 0, y: 100 } },
            ],
            edges: [{ id: "e1", source: "trigger", target: "mail" }],
          },
        })
      ).json;
      expect((await req("POST", `/api/workflows/${mail.id}/publish`, {})).status).toBe(200);
      const run2 = await req("POST", `/api/workflows/${mail.id}/run`, { mode: "manual", useMocks: false });
      const exec2 = await waitForRun(run2.json.executionId ?? run2.json.id);
      expect(exec2.status).toBe("failed");
      expect(JSON.stringify(exec2)).toMatch(/No email server is connected/);
    } finally {
      app.ctx.config.allowSimulated = true;
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/api/server.ts";
import type { App } from "../src/app.ts";
import { testApp } from "./helpers.ts";

/**
 * Every template, end to end:
 *  1. installed through the setup wizard with fake keys and published (no validation errors,
 *     connections attached to every step that needs one);
 *  2. executed with realistic trigger data. Templates that can run offline are driven for real
 *     (form submitted, webhook called, record added); the rest run as test runs, where external
 *     services are simulated and tables are real.
 */
let app: App;
let base = "";
let cookie = "";
let csrf = "";

async function req(method: string, path: string, body?: unknown, raw = false) {
  const headers: Record<string, string> = {};
  if (cookie && !raw) headers.cookie = cookie;
  if (csrf && method !== "GET" && !raw) headers["x-csrf-token"] = csrf;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = res.headers.get("set-cookie");
  if (sc && !raw) cookie = sc.split(";")[0]!;
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function signUp(email: string) {
  cookie = "";
  csrf = "";
  const reg = await req("POST", "/api/auth/register", { email, name: "Tester", password: "correct horse battery staple" });
  csrf = reg.json.csrfToken;
}

beforeAll(async () => {
  app = await testApp();
  // Google's YouTube API is faked so the test is deterministic and works offline.
  const realFetch = app.ctx.fetch;
  (app.ctx as { fetch: unknown }).fetch = (url: string, init?: unknown) => {
    if (String(url).startsWith("https://www.googleapis.com/youtube/v3/videos")) {
      const body = { items: [{ id: "abc123def45", snippet: { title: "My new video", description: "A walkthrough of our new feature.", tags: ["demo"], channelId: "UC_test", channelTitle: "Test channel", publishedAt: "2026-01-01T00:00:00Z", categoryId: "28" }, statistics: { viewCount: "10", likeCount: "2", commentCount: "1" }, contentDetails: { duration: "PT3M" } }] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return (realFetch as (u: string, i?: unknown) => Promise<Response>)(url, init);
  };
  const server = await buildServer(app.ctx);
  await server.listen({ port: 0, host: "127.0.0.1" });
  base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
});

afterAll(async () => {
  await app.close();
});

const fillField = (f: any) => (f.type === "select" ? (f.default ?? f.options[0].value) : f.type === "number" ? (f.default ?? "1") : f.type === "email" ? "ops@company.test" : f.type === "secret" ? `secret-${f.key}` : (f.default ?? `test-${f.key}`));
const fillInput = (i: any) => (i.type === "select" ? (i.default ?? i.options[0].value) : i.type === "email" ? "ops@company.test" : (i.default ?? "UC_test_channel_id"));

async function templates(): Promise<any[]> {
  return (await req("GET", "/api/templates")).json;
}

/** Installs a template as the wizard would: fake keys for everything except the presets in `skip`. */
async function install(t: any, opts: { skip?: string[]; publish?: boolean } = {}) {
  const connections: Record<string, any> = {};
  for (const r of t.requires) connections[r.preset] = opts.skip?.includes(r.preset) ? { skip: true } : { values: Object.fromEntries(r.fields.map((f: any) => [f.key, fillField(f)])) };
  const inputs = Object.fromEntries(t.inputs.map((i: any) => [i.key, fillInput(i)]));
  const res = await req("POST", `/api/templates/${t.id}/instantiate`, { inputs, connections, publish: opts.publish === true });
  expect(res.status, `${t.id}: ${JSON.stringify(res.json)}`).toBe(200);
  return res.json;
}

async function settle(executionId: string, done = ["succeeded", "failed", "waiting"], rounds = 100) {
  let exec: any;
  for (let i = 0; i < rounds; i++) {
    await app.worker.drain();
    exec = (await req("GET", `/api/executions/${executionId}`)).json;
    if (done.includes(exec.status)) return exec;
    await new Promise((r) => setTimeout(r, 100));
  }
  return exec;
}

async function latestExecution(workflowId: string) {
  for (let i = 0; i < 60; i++) {
    await app.worker.drain();
    const list = (await req("GET", `/api/executions?workflowId=${workflowId}&limit=5`)).json.items;
    if (list.length) return list[0];
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("no execution started");
}

const failureText = (exec: any) => JSON.stringify({ status: exec.status, error: exec.error, steps: exec.steps?.filter((s: any) => s.status === "failed").map((s: any) => ({ id: s.node_id, error: s.error })) });

async function rowsOf(tableName: string): Promise<any[]> {
  const table = (await req("GET", "/api/tables")).json.find((t: any) => t.name === tableName);
  const rows = (await req("GET", `/api/tables/${table.id}/rows?limit=100`)).json;
  return (rows.rows ?? rows.items ?? rows).map((r: any) => ({ id: r.id, ...(r.data ?? r) }));
}

describe("every template works", () => {
  let all: any[];

  it("behaves correctly when run with realistic data", async () => {
    await signUp("runs@example.com");
    all = await templates();
    expect(all.length).toBeGreaterThanOrEqual(12);
    const by = (id: string) => all.find((t) => t.id === id)!;
    const skipAiAndMail = ["ai", "smtp"]; // offline runs use the built-in simulations for these

    // --- Lead intake: form -> score -> save -> draft -> approval -> email -> marked contacted
    {
      const r = await install(by("lead-intake-qualification"), { skip: skipAiAndMail });
      expect((await req("POST", `/api/workflows/${r.workflow.id}/publish`, {})).status).toBe(200);
      const slug = r.resources.forms[0].slug;
      const submit = await req("POST", `/api/public/forms/${slug}`, { name: "Ada", email: "ada@lead.test", company: "Lovelace Ltd", message: "We have budget and need a demo next week" }, true);
      expect(submit.status, JSON.stringify(submit.json)).toBe(200);
      const exec0 = await latestExecution(r.workflow.id);
      const waiting = await settle(exec0.id);
      expect(waiting.status, failureText(waiting)).toBe("waiting");
      const pending = (await req("GET", "/api/approvals")).json;
      expect(pending).toHaveLength(1);
      expect((await req("POST", `/api/approvals/${pending[0].id}/decision`, { decision: "approved" })).status).toBe(200);
      const done = await settle(exec0.id, ["succeeded", "failed"]);
      expect(done.status, failureText(done)).toBe("succeeded");
      const lead = (await rowsOf("Leads")).find((x) => x.email === "ada@lead.test");
      expect(lead).toMatchObject({ status: "contacted" });
      expect(lead.score).toBeTruthy();
      const outbox = (await req("GET", "/api/outbox")).json;
      expect(outbox.some((m: any) => String(m.to_addresses).includes("ada@lead.test"))).toBe(true);
    }

    // --- Webhook lead capture: validates, de-duplicates and saves
    {
      const r = await install(by("webhook-lead-capture"));
      expect((await req("POST", `/api/workflows/${r.workflow.id}/publish`, {})).status).toBe(200);
      const url = ((await req("GET", `/api/workflows/${r.workflow.id}`)).json.webhookUrl as string).replace(/^https?:\/\/[^/]+/, base);
      const send = (b: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
      const first = await send({ name: " Grace Hopper ", email: "Grace@Lead.test", company: "Navy", source: "ad" });
      expect(first.status).toBe(202);
      const exec = await settle(((await first.json()) as any).executionId);
      expect(exec.status, failureText(exec)).toBe("succeeded");
      const dup = await send({ name: "Grace Hopper", email: "grace@lead.test" });
      expect(((await dup.json()) as any).duplicate).toBe(true);
      const bad = await send({ name: "Nobody", email: "not-an-email" });
      await settle(((await bad.json()) as any).executionId, ["succeeded", "failed"]);
      const rows = (await rowsOf("Leads")).filter((x) => String(x.email).includes("grace@lead.test"));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ email: "grace@lead.test", name: "Grace Hopper", source: "ad" });
      expect((await rowsOf("Leads")).some((x) => x.name === "Nobody")).toBe(false);
    }

    // --- Inbound email triage: classify, summarize, task record, notify
    {
      const r = await install(by("email-triage"), { skip: skipAiAndMail });
      expect((await req("POST", `/api/workflows/${r.workflow.id}/publish`, {})).status).toBe(200);
      const url = ((await req("GET", `/api/workflows/${r.workflow.id}`)).json.webhookUrl as string).replace(/^https?:\/\/[^/]+/, base);
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subject: "Pricing question", text: "Hello, how much does the team plan cost for 10 people?", from: "buyer@lead.test" }) });
      const exec = await settle(((await res.json()) as any).executionId);
      expect(exec.status, failureText(exec)).toBe("succeeded");
      expect((await rowsOf("Follow-up tasks")).length).toBeGreaterThan(0);
      expect((await req("GET", "/api/outbox")).json.some((m: any) => String(m.to_addresses).includes("ops@company.test"))).toBe(true);
    }

    // --- Support ticket routing: form -> categorize -> switch -> ticket row
    {
      const r = await install(by("support-routing"), { skip: skipAiAndMail });
      expect((await req("POST", `/api/workflows/${r.workflow.id}/publish`, {})).status).toBe(200);
      const slug = r.resources.forms[0].slug;
      const submit = await req("POST", `/api/public/forms/${slug}`, { email: "cust@lead.test", subject: "I was charged twice", details: "My invoice shows two charges this month." }, true);
      expect(submit.status, JSON.stringify(submit.json)).toBe(200);
      const exec = await settle((await latestExecution(r.workflow.id)).id);
      expect(exec.status, failureText(exec)).toBe("succeeded");
      expect((await rowsOf("Tickets")).find((x) => x.email === "cust@lead.test")).toBeTruthy();
    }

    // --- Customer onboarding: new customer -> welcome email -> waits 3 days
    {
      const r = await install(by("customer-onboarding"), { skip: skipAiAndMail });
      expect((await req("POST", `/api/workflows/${r.workflow.id}/publish`, {})).status).toBe(200);
      const table = r.resources.tables.find((t: any) => t.name === "Customers");
      expect((await req("POST", `/api/tables/${table.id}/rows`, { data: { name: "Hedy", email: "hedy@lead.test" } })).status).toBe(200);
      const exec = await settle((await latestExecution(r.workflow.id)).id);
      expect(exec.status, failureText(exec)).toBe("waiting");
      const outbox = (await req("GET", "/api/outbox")).json;
      expect(outbox.some((m: any) => String(m.to_addresses).includes("hedy@lead.test") && /Welcome aboard, Hedy/.test(m.subject))).toBe(true);
    }

    // --- Templates that need outside services: test runs (external calls simulated)
    const sample = (type: string) => app.ctx.registry.getNode(type)!.sampleOutput;
    const testRuns: Array<{ id: string; payload: unknown }> = [
      { id: "daily-report", payload: sample("trigger.schedule") },
      { id: "scheduled-export", payload: sample("trigger.schedule") },
      { id: "failure-alerts", payload: sample("trigger.execution_failed") },
      { id: "crm-sync", payload: { event: "table.row_updated", row: { id: "row_1", data: { email: "ada@lead.test", name: "Ada Lovelace", company: "Lovelace Ltd", score: "hot" } } } },
      { id: "whatsapp-support", payload: sample("trigger.whatsapp_message") },
      { id: "youtube-content", payload: sample("trigger.youtube_new_video") },
    ];
    for (const t of testRuns) {
      const r = await install(by(t.id), { skip: ["ai", "smtp"] });
      const run = await req("POST", `/api/workflows/${r.workflow.id}/run`, { payload: t.payload, mode: "test", useMocks: true });
      expect(run.status, `${t.id}: ${JSON.stringify(run.json)}`).toBeLessThan(300);
      const id = run.json.executionId ?? run.json.id;
      let exec = await settle(id);
      if (t.id === "whatsapp-support") {
        // The reply is only sent after a person approves it.
        expect(exec.status, `${t.id}: ${failureText(exec)}`).toBe("waiting");
        const pending = (await req("GET", "/api/approvals")).json;
        expect(pending.length, "whatsapp approval").toBeGreaterThan(0);
        expect((await req("POST", `/api/approvals/${pending[0].id}/decision`, { decision: "approved" })).status).toBe(200);
        exec = await settle(id, ["succeeded", "failed"]);
      }
      expect(exec.status, `${t.id}: ${failureText(exec)}`).toBe("succeeded");
    }
  }, 240_000);

  it("installs and publishes all templates from the wizard with fake keys, connecting every step", async () => {
    await signUp("wizard@example.com");
    const prefixes: Array<[string, string]> = [
      ["ai.", "ai"],
      ["email.send", "smtp"],
      ["hubspot.", "hubspot"],
      ["slack.", "slack"],
      ["whatsapp.", "whatsapp"],
      ["trigger.whatsapp", "whatsapp"],
      ["youtube.", "google_api_key"],
      ["trigger.youtube", "google_api_key"],
    ];
    for (const t of all) {
      const r = await install(t, { publish: true });
      expect(r.published, `${t.id}: ${JSON.stringify(r.publishError)}`).toBe(true);
      expect(r.publishError).toBeUndefined();
      const def = (await req("GET", `/api/workflows/${r.workflow.id}`)).json.draft_definition;
      const ids = Object.fromEntries(r.resources.connections.map((c: any) => [c.preset, c.id]));
      for (const n of def.nodes) {
        for (const [prefix, preset] of prefixes) {
          if (n.type.startsWith(prefix) && ids[preset]) expect(n.credentialId, `${t.id}/${n.id}`).toBe(ids[preset]);
        }
      }
      // Required settings are applied, never left as placeholders.
      expect(JSON.stringify(def)).not.toMatch(/example\.com|UC_your_channel_id/);
    }
    // No drain here: published schedules and polls would try to reach outside services.
  }, 240_000);
});

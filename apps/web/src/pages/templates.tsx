import { CheckCircle2, KeyRound, LayoutTemplate, Rocket } from "lucide-react";
import { useMemo, useState } from "react";
import { get, post } from "../api";
import { useRouter } from "../router";
import { useSession } from "../session";
import { Button, Empty, ErrorBox, Field, Loading, Modal, errorMessage, useAsync } from "../ui";

interface TemplateField {
  key: string;
  label: string;
  type: "text" | "secret" | "select" | "number" | "email";
  required?: boolean;
  placeholder?: string;
  help?: string;
  default?: string;
  options?: Array<{ value: string; label: string }>;
  showWhen?: { key: string; equals: string[] };
}
interface Requirement {
  preset: string;
  label: string;
  credentialType: string;
  help: string;
  helpUrl?: string;
  reason?: string;
  fields: TemplateField[];
}
interface Template {
  id: string;
  name: string;
  category: string;
  description: string;
  integrations: string[];
  setup: string[];
  requires: Requirement[];
  inputs: Array<{ key: string; label: string; type: "text" | "email" | "select"; required?: boolean; default?: string; placeholder?: string; help?: string; options?: Array<{ value: string; label: string }> }>;
  installed: Array<{ id: string; name: string; status: string }>;
}
interface Credential {
  id: string;
  name: string;
  type: string;
}
interface SetupResult {
  workflow: { id: string; name: string; trigger_type: string | null };
  helpers: Array<{ id: string; name: string }>;
  resources: { tables: Array<{ id: string; name: string }>; forms: Array<{ id: string; name: string; slug: string }>; connections: Array<{ id: string; name: string; created: boolean }> };
  setup: string[];
  published: boolean;
  publishError?: { message: string; issues: string[] };
  manualRun: boolean;
}

export function TemplatesPage() {
  const { can } = useSession();
  const list = useAsync(() => get<Template[]>("/api/templates"));
  const [category, setCategory] = useState("All");
  const [active, setActive] = useState<Template | null>(null);
  if (list.error)
    return (
      <div className="page">
        <ErrorBox error={list.error} onRetry={list.reload} />
      </div>
    );
  if (!list.data) return <Loading />;
  const categories = ["All", ...new Set(list.data.map((t) => t.category))];
  const items = list.data.filter((t) => category === "All" || t.category === category);

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Templates</h1>
          <p>Pick a template, enter your API keys and settings, and it is created, connected and published in one step.</p>
        </div>
      </div>
      <div className="tabs">
        {categories.map((c) => (
          <button key={c} className={category === c ? "active" : ""} onClick={() => setCategory(c)}>
            {c}
          </button>
        ))}
      </div>
      {items.length === 0 ? (
        <Empty title="No templates" icon={<LayoutTemplate size={32} />} />
      ) : (
        <div className="grid grid-3">
          {items.map((t) => (
            <div key={t.id} className="card hover tpl-card">
              <span className="badge violet" style={{ alignSelf: "flex-start" }}>
                {t.category}
              </span>
              <h3>{t.name}</h3>
              <div className="muted small" style={{ flex: 1 }}>
                {t.description}
              </div>
              {t.requires.length > 0 && (
                <div className="row small muted" style={{ gap: 6 }}>
                  <KeyRound size={14} /> Needs: {t.requires.map((r) => r.label).join(", ")}
                </div>
              )}
              {t.installed.length > 0 && (
                <div className="small muted">
                  Installed {t.installed.length > 1 ? `${t.installed.length} times` : "already"}
                </div>
              )}
              {can("editor") && (
                <Button variant="primary" onClick={() => setActive(t)}>
                  Use template
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      {active && (
        <SetupModal
          template={active}
          onClose={() => {
            setActive(null);
            void list.reload();
          }}
        />
      )}
    </div>
  );
}

type ConnState = { mode: "new" | "existing" | "skip"; existingId: string; values: Record<string, string> };

function SetupModal({ template, onClose }: { template: Template; onClose: () => void }) {
  const { navigate } = useRouter();
  const creds = useAsync(() => get<Credential[]>("/api/credentials"));
  const [inputs, setInputs] = useState<Record<string, string>>(() => Object.fromEntries(template.inputs.map((i) => [i.key, i.default ?? ""])));
  const [conns, setConns] = useState<Record<string, ConnState>>(() =>
    Object.fromEntries(template.requires.map((r) => [r.preset, { mode: "new" as const, existingId: "", values: Object.fromEntries(r.fields.filter((f) => f.default).map((f) => [f.key, f.default!])) }])),
  );
  const [busy, setBusy] = useState<"publish" | "draft" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SetupResult | null>(null);
  const [run, setRun] = useState<{ state: "idle" | "running" | "started"; executionId?: string; error?: string }>({ state: "idle" });

  const saved = (r: Requirement) => (creds.data ?? []).filter((c) => c.type === r.credentialType);
  const visible = (f: TemplateField, values: Record<string, string>) => !f.showWhen || f.showWhen.equals.includes(values[f.showWhen.key] ?? "");

  const missing = useMemo(() => {
    const out: string[] = [];
    for (const i of template.inputs) if (i.required && !inputs[i.key]?.trim()) out.push(i.label);
    for (const r of template.requires) {
      const c = conns[r.preset]!;
      if (c.mode === "skip") out.push(r.label);
      else if (c.mode === "existing") {
        if (!c.existingId) out.push(r.label);
      } else for (const f of r.fields) if (f.required && visible(f, c.values) && !c.values[f.key]?.trim()) out.push(`${r.label}: ${f.label}`);
    }
    return out;
  }, [inputs, conns, template]);

  const submit = async (publish: boolean) => {
    setBusy(publish ? "publish" : "draft");
    setError(null);
    try {
      const connections: Record<string, { existingId?: string; values?: Record<string, string>; skip?: boolean }> = {};
      for (const r of template.requires) {
        const c = conns[r.preset]!;
        connections[r.preset] = c.mode === "skip" ? { skip: true } : c.mode === "existing" ? { existingId: c.existingId } : { values: c.values };
      }
      setResult(await post<SetupResult>(`/api/templates/${template.id}/instantiate`, { inputs, connections, publish }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const runNow = async () => {
    if (!result) return;
    setRun({ state: "running" });
    try {
      const r = await post<{ executionId: string }>(`/api/workflows/${result.workflow.id}/run`, { mode: "manual", useMocks: false });
      setRun({ state: "started", executionId: r.executionId });
    } catch (err) {
      setRun({ state: "idle", error: errorMessage(err) });
    }
  };

  if (result) {
    return (
      <Modal
        title={result.published ? "Your workflow is live" : "Created as a draft"}
        onClose={onClose}
        footer={
          <>
            <Button onClick={() => navigate(`/workflows/${result.workflow.id}`)}>Open in editor</Button>
            {result.published && result.manualRun && run.state !== "started" && (
              <Button variant="primary" loading={run.state === "running"} onClick={() => void runNow()}>
                <Rocket size={15} /> Run now
              </Button>
            )}
            {run.state === "started" && (
              <Button variant="primary" onClick={() => navigate(`/executions/${run.executionId}`)}>
                See the run
              </Button>
            )}
          </>
        }
      >
        {result.published ? (
          <div className="alert info row">
            <CheckCircle2 size={16} />
            <span>
              <b>{result.workflow.name}</b> is published and active.
            </span>
          </div>
        ) : result.publishError ? (
          <div className="alert warn">
            <b>{result.publishError.message}</b>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {result.publishError.issues.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="muted">The workflow was created as a draft. Open it in the editor and click Publish when you're ready.</div>
        )}
        {run.error && <div className="alert error">{run.error}</div>}
        {run.state === "started" && <div className="alert info">Started. It runs in a few seconds; open the run to watch it.</div>}
        {result.resources.connections.length > 0 && (
          <div className="small">
            Connections: {result.resources.connections.map((c) => `${c.name}${c.created ? " (saved, encrypted)" : ""}`).join(", ")}
          </div>
        )}
        {result.resources.tables.length > 0 && <div className="small">Tables: {result.resources.tables.map((t) => t.name).join(", ")}</div>}
        {result.resources.forms.map((f) => (
          <div key={f.id} className="small">
            Public form "{f.name}":{" "}
            <a href={`/f/${f.slug}`} target="_blank" rel="noreferrer">{`${window.location.origin}/f/${f.slug}`}</a>
          </div>
        ))}
        {result.setup.length > 0 && (
          <>
            <div className="label">Good to know</div>
            <ul style={{ margin: 0, paddingLeft: 18 }} className="small">
              {result.setup.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          </>
        )}
      </Modal>
    );
  }

  return (
    <Modal
      title={template.name}
      wide
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button loading={busy === "draft"} disabled={busy !== null || template.inputs.some((i) => i.required && !inputs[i.key]?.trim())} onClick={() => void submit(false)}>
            Create as draft
          </Button>
          <Button variant="primary" loading={busy === "publish"} disabled={busy !== null || missing.length > 0} onClick={() => void submit(true)}>
            Create and publish
          </Button>
        </>
      }
    >
      <div className="muted">{template.description}</div>
      {template.installed.length > 0 && template.setup.length >= 0 && <div className="alert info small">You already have this template ({template.installed.map((w) => w.name).join(", ")}). Tables, forms and saved keys are reused, not duplicated.</div>}

      {template.inputs.length > 0 && (
        <>
          <div className="label">Settings</div>
          {template.inputs.map((i) => (
            <Field key={i.key} label={i.label} help={i.help}>
              {i.type === "select" ? (
                <select className="input" value={inputs[i.key]} onChange={(e) => setInputs({ ...inputs, [i.key]: e.target.value })}>
                  {i.options?.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input className="input" type={i.type === "email" ? "email" : "text"} placeholder={i.placeholder} value={inputs[i.key]} onChange={(e) => setInputs({ ...inputs, [i.key]: e.target.value })} />
              )}
            </Field>
          ))}
        </>
      )}

      {template.requires.map((r) => {
        const c = conns[r.preset]!;
        const options = saved(r);
        const set = (patch: Partial<ConnState>) => setConns({ ...conns, [r.preset]: { ...c, ...patch } });
        return (
          <div key={r.preset} className="stack" style={{ gap: 10 }}>
            <div className="label">
              <KeyRound size={14} /> {r.label}
            </div>
            <div className="small muted">
              {r.reason ? `${r.reason} ` : ""}
              {r.help}{" "}
              {r.helpUrl && (
                <a href={r.helpUrl} target="_blank" rel="noreferrer">
                  Open console
                </a>
              )}
            </div>
            <select className="input" aria-label={`${r.label} connection`} value={c.mode === "existing" ? `existing:${c.existingId}` : c.mode} onChange={(e) => (e.target.value.startsWith("existing:") ? set({ mode: "existing", existingId: e.target.value.slice(9) }) : set({ mode: e.target.value as "new" | "skip" }))}>
              <option value="new">Enter a new key</option>
              {options.map((o) => (
                <option key={o.id} value={`existing:${o.id}`}>
                  Use saved: {o.name}
                </option>
              ))}
              <option value="skip">Skip for now (create as a draft)</option>
            </select>
            {c.mode === "new" &&
              r.fields
                .filter((f) => visible(f, c.values))
                .map((f) => (
                  <Field key={f.key} label={`${f.label}${f.required ? " *" : ""}`} help={f.help}>
                    {f.type === "select" ? (
                      <select className="input" value={c.values[f.key] ?? f.default ?? ""} onChange={(e) => set({ values: { ...c.values, [f.key]: e.target.value } })}>
                        {f.options?.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        className="input"
                        type={f.type === "secret" ? "password" : f.type === "number" ? "number" : "text"}
                        autoComplete="off"
                        placeholder={f.placeholder}
                        value={c.values[f.key] ?? ""}
                        onChange={(e) => set({ values: { ...c.values, [f.key]: e.target.value } })}
                      />
                    )}
                  </Field>
                ))}
            {c.mode === "new" && <div className="small faint">Saved encrypted. It is never shown again.</div>}
          </div>
        );
      })}

      {error && <div className="alert error">{error}</div>}
      {missing.length > 0 && <div className="small faint">To publish, still needed: {missing.join(", ")}.</div>}
    </Modal>
  );
}

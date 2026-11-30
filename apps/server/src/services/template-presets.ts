/**
 * Connection presets for templates: the few fields a person types (usually one
 * API key) and how they map onto a stored, encrypted connection. A template
 * declares which presets it needs; the setup wizard asks for them, creates the
 * connections, attaches them to the right steps and publishes.
 */
export interface TemplateField {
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

export interface ConnectionPreset {
  key: string;
  label: string;
  /** Connection type stored by the platform. */
  credentialType: string;
  help: string;
  helpUrl?: string;
  fields: TemplateField[];
  toCredential(values: Record<string, string>): { name: string; data: Record<string, unknown> };
}

const v = (values: Record<string, string>, key: string) => (values[key] ?? "").trim();

export const PRESETS: Record<string, ConnectionPreset> = {
  ai: {
    key: "ai",
    label: "AI model",
    credentialType: "ai_provider",
    help: "Used by the AI steps (scoring, drafting, summarizing). Your provider bills you directly.",
    fields: [
      {
        key: "provider",
        label: "Provider",
        type: "select",
        required: true,
        default: "anthropic",
        options: [
          { value: "anthropic", label: "Anthropic (Claude)" },
          { value: "openai", label: "OpenAI" },
          { value: "custom", label: "Other OpenAI-compatible service" },
        ],
      },
      { key: "apiKey", label: "API key", type: "secret", required: true, placeholder: "Paste your API key" },
      { key: "model", label: "Model", type: "text", placeholder: "e.g. claude-haiku-5-5", help: "Leave empty to use the default for Anthropic. Required for OpenAI and others." },
      { key: "baseUrl", label: "Base URL", type: "text", placeholder: "https://api.example.com/v1", showWhen: { key: "provider", equals: ["custom"] }, required: true },
    ],
    toCredential(values) {
      const provider = v(values, "provider") || "anthropic";
      const apiKey = v(values, "apiKey");
      const model = v(values, "model");
      if (provider === "anthropic") return { name: "AI model (Anthropic)", data: { provider: "anthropic", apiKey, defaultModel: model || "claude-haiku-5-5" } };
      if (provider === "openai") return { name: "AI model (OpenAI)", data: { provider: "openai_compatible", baseUrl: "https://api.openai.com/v1", apiKey, defaultModel: model } };
      return { name: "AI model (custom)", data: { provider: "openai_compatible", baseUrl: v(values, "baseUrl"), apiKey, defaultModel: model } };
    },
  },
  smtp: {
    key: "smtp",
    label: "Email (SMTP)",
    credentialType: "smtp",
    help: "Needed to actually deliver email. Use your email provider's SMTP details (an app password for Gmail or Outlook).",
    fields: [
      { key: "host", label: "SMTP host", type: "text", required: true, placeholder: "smtp.gmail.com" },
      { key: "port", label: "Port", type: "number", required: true, default: "587" },
      { key: "username", label: "Username", type: "text", placeholder: "you@example.com" },
      { key: "password", label: "Password or app password", type: "secret" },
      { key: "from", label: "Send from", type: "text", placeholder: "Your Name <you@example.com>" },
    ],
    toCredential(values) {
      const port = Number(v(values, "port")) || 587;
      return { name: "Email (SMTP)", data: { host: v(values, "host"), port, secure: port === 465, username: v(values, "username"), password: values.password ?? "", from: v(values, "from") } };
    },
  },
  hubspot: {
    key: "hubspot",
    label: "HubSpot",
    credentialType: "hubspot",
    help: "A HubSpot private-app access token (Settings → Integrations → Private Apps) with contacts read/write.",
    fields: [{ key: "accessToken", label: "Access token", type: "secret", required: true }],
    toCredential: (values) => ({ name: "HubSpot", data: { accessToken: v(values, "accessToken") } }),
  },
  slack: {
    key: "slack",
    label: "Slack",
    credentialType: "slack_webhook",
    help: "A Slack incoming-webhook URL for the channel that should get messages.",
    fields: [{ key: "url", label: "Webhook URL", type: "secret", required: true, placeholder: "https://hooks.slack.com/services/…" }],
    toCredential: (values) => ({ name: "Slack", data: { url: v(values, "url") } }),
  },
  google_places: {
    key: "google_places",
    label: "Google Places API",
    credentialType: "http_auth",
    help: "An API key with the Places API (New) enabled and billing switched on in Google Cloud.",
    helpUrl: "https://console.cloud.google.com/apis/library",
    fields: [{ key: "apiKey", label: "API key", type: "secret", required: true, placeholder: "AIza…" }],
    toCredential: (values) => ({ name: "Google Places", data: { authType: "header", headerName: "X-Goog-Api-Key", headerValue: v(values, "apiKey") } }),
  },
  google_api_key: {
    key: "google_api_key",
    label: "Google API key (YouTube)",
    credentialType: "google",
    help: "A Google Cloud API key with the YouTube Data API v3 enabled. Reads public data only.",
    fields: [{ key: "apiKey", label: "API key", type: "secret", required: true, placeholder: "AIza…" }],
    toCredential: (values) => ({ name: "Google API key", data: { apiKey: v(values, "apiKey") } }),
  },
  whatsapp: {
    key: "whatsapp",
    label: "WhatsApp Business",
    credentialType: "whatsapp_cloud",
    help: "From your Meta app's WhatsApp settings. After publishing, add this workflow's webhook URL and the verify token in Meta's webhook settings.",
    fields: [
      { key: "accessToken", label: "Access token", type: "secret", required: true },
      { key: "phoneNumberId", label: "Phone number ID", type: "text", required: true },
      { key: "appSecret", label: "App secret", type: "secret", required: true },
      { key: "verifyToken", label: "Webhook verify token", type: "secret", required: true, placeholder: "Any random string you choose" },
    ],
    toCredential: (values) => ({
      name: "WhatsApp Business",
      data: { accessToken: v(values, "accessToken"), phoneNumberId: v(values, "phoneNumberId"), appSecret: v(values, "appSecret"), verifyToken: v(values, "verifyToken"), apiVersion: "v23.0" },
    }),
  },
};

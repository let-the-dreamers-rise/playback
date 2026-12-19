// Minimal Jira Cloud REST client for Playback. It acts as the invoking user with the
// user token Forge forwards (x-forge-oauth-user), so Playback can only see and do what
// that user can.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export type JiraCreds = { apiBaseUrl: string; userToken: string };

export type IssueContext = {
  key: string;
  summary: string;
  issueType: string;
  description: string;
  acceptanceCriteria?: string | undefined;
  comments: { author: string; text: string }[];
  links: { title: string; url: string }[];
};

export type Adf = {
  type: string;
  version?: number | undefined;
  text?: string | undefined;
  content?: Adf[] | undefined;
  attrs?: Record<string, unknown> | undefined;
  marks?: unknown[] | undefined;
};

// Flatten Atlassian Document Format to plain text, keeping links and list structure readable.
export function adfToText(node: unknown): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  const n = node as Adf;
  if (n.type === "text") {
    const link = (
      n.marks as
        | { type: string; attrs?: { href?: string | undefined } }[]
        | undefined
    )?.find((m) => m.type === "link");
    return link?.attrs?.href && link.attrs.href !== n.text
      ? `${n.text} (${link.attrs.href})`
      : (n.text ?? "");
  }
  if (n.type === "hardBreak") return "\n";
  if (n.type === "inlineCard" || n.type === "blockCard")
    return String(n.attrs?.url ?? "");
  if (n.type === "mention") return String(n.attrs?.text ?? "");
  const inner = (n.content ?? []).map(adfToText).join("");
  switch (n.type) {
    case "paragraph":
    case "heading":
      return `${inner}\n`;
    case "listItem":
      return `- ${inner.trim()}\n`;
    case "codeBlock":
      return `\n${inner}\n`;
    default:
      return inner;
  }
}

// Acceptance criteria live in a custom field on many sites, or under a heading in the description.
export function extractAcceptanceCriteria(
  fields: Record<string, unknown>,
  names: Record<string, string>,
  description: string,
) {
  for (const [id, name] of Object.entries(names)) {
    if (/acceptance criteria/i.test(name) && fields[id])
      return adfToText(fields[id]).trim() || undefined;
  }
  const m = description.match(
    /acceptance criteria:?\s*\n([\s\S]+?)(\n[A-Z][^\n]{0,40}:?\n|$)/i,
  );
  return m?.[1]?.trim() || undefined;
}

export class JiraClient {
  constructor(
    private readonly creds: JiraCreds,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(path: string, init: RequestInit = {}) {
    const res = await this.fetchImpl(`${this.creds.apiBaseUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${this.creds.userToken}`,
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok)
      throw new Error(
        `Jira ${init.method ?? "GET"} ${path.split("?")[0]} -> ${res.status}`,
      );
    return res.status === 204 ? undefined : res.json();
  }

  async issue(key: string): Promise<IssueContext> {
    const body = (await this.call(
      `/rest/api/3/issue/${encodeURIComponent(key)}?expand=names&fields=summary,description,issuetype,comment,*all`,
    )) as {
      key: string;
      fields: Record<string, unknown>;
      names?: Record<string, string> | undefined;
    };
    const f = body.fields;
    const description = adfToText(f.description).trim();
    const comments = (
      ((f.comment as { comments?: unknown[] | undefined })?.comments ?? []) as {
        author?: { displayName?: string | undefined };
        body?: unknown | undefined;
      }[]
    )
      .slice(-8)
      .map((c) => ({
        author: c.author?.displayName ?? "someone",
        text: adfToText(c.body).trim(),
      }));
    let links: IssueContext["links"] = [];
    try {
      const remote = (await this.call(
        `/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`,
      )) as {
        object?: { title?: string | undefined; url?: string | undefined };
      }[];
      links = remote.flatMap((r) =>
        r.object?.url
          ? [{ title: r.object.title ?? r.object.url, url: r.object.url }]
          : [],
      );
    } catch {
      // Remote links are optional context.
    }
    return {
      key: body.key,
      summary: String(f.summary ?? ""),
      issueType: String(
        (f.issuetype as { name?: string | undefined })?.name ?? "",
      ),
      description,
      acceptanceCriteria: extractAcceptanceCriteria(
        f,
        body.names ?? {},
        description,
      ),
      comments,
      links,
    };
  }

  async setProperty(
    key: string,
    property: string,
    value: unknown,
  ): Promise<void> {
    await this.call(
      `/rest/api/3/issue/${encodeURIComponent(key)}/properties/${encodeURIComponent(property)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      },
    );
  }

  async getProperty<T>(key: string, property: string): Promise<T | undefined> {
    try {
      return (
        (await this.call(
          `/rest/api/3/issue/${encodeURIComponent(key)}/properties/${encodeURIComponent(property)}`,
        )) as { value: T }
      ).value;
    } catch {
      return undefined;
    }
  }

  // Enhanced JQL search (the old /search endpoint is retired). Returns issue keys, summaries
  // and the requested entity properties.
  async search(
    jql: string,
    properties: string[] = [],
    max = 50,
  ): Promise<
    { key: string; summary: string; properties: Record<string, unknown> }[]
  > {
    const body = (await this.call("/rest/api/3/search/jql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jql,
        fields: ["summary"],
        properties,
        maxResults: max,
      }),
    })) as {
      issues?: {
        key: string;
        fields?: { summary?: string | undefined };
        properties?: Record<string, unknown> | undefined;
      }[];
    };
    return (body.issues ?? []).map((i) => ({
      key: i.key,
      summary: i.fields?.summary ?? "",
      properties: i.properties ?? {},
    }));
  }

  // Links the work item to the culprit pull request, so the link shows on the issue and in the
  // Teamwork Graph (bug -> PR -> author).
  async remoteLink(
    key: string,
    link: {
      url: string;
      title: string;
      summary?: string | undefined;
      globalId?: string | undefined;
    },
  ): Promise<void> {
    await this.call(`/rest/api/3/issue/${encodeURIComponent(key)}/remotelink`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        globalId: link.globalId ?? link.url,
        relationship: "introduced by",
        object: {
          url: link.url,
          title: link.title,
          summary: link.summary,
          icon: { title: "Playback" },
        },
      }),
    });
  }

  async comment(key: string, doc: Adf): Promise<void> {
    await this.call(`/rest/api/3/issue/${encodeURIComponent(key)}/comment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: doc }),
    });
  }

  async attach(
    key: string,
    files: { path: string; name?: string | undefined; type: string }[],
  ): Promise<{ id: string; filename: string; content: string }[]> {
    if (!files.length) return [];
    const form = new FormData();
    for (const file of files)
      form.append(
        "file",
        new Blob([readFileSync(file.path)], { type: file.type }),
        file.name ?? basename(file.path),
      );
    return (await this.call(
      `/rest/api/3/issue/${encodeURIComponent(key)}/attachments`,
      {
        method: "POST",
        headers: { "X-Atlassian-Token": "no-check" },
        body: form,
      },
    )) as { id: string; filename: string; content: string }[];
  }
}

// ADF builders for the Playback comment.
export const adf = {
  doc: (...content: Adf[]): Adf => ({ type: "doc", version: 1, content }),
  p: (...content: Adf[]): Adf => ({ type: "paragraph", content }),
  text: (text: string, ...marks: string[]): Adf => ({
    type: "text",
    text,
    ...(marks.length ? { marks: marks.map((type) => ({ type })) } : {}),
  }),
  link: (text: string, href: string): Adf => ({
    type: "text",
    text,
    marks: [{ type: "link", attrs: { href } }],
  }),
  panel: (
    panelType: "success" | "error" | "warning" | "info",
    ...content: Adf[]
  ): Adf => ({ type: "panel", attrs: { panelType }, content }),
  bullets: (items: Adf[][]): Adf => ({
    type: "bulletList",
    content: items.map((c) => ({
      type: "listItem",
      content: [{ type: "paragraph", content: c }],
    })),
  }),
  code: (text: string, language = "typescript"): Adf => ({
    type: "codeBlock",
    attrs: { language },
    content: [{ type: "text", text }],
  }),
  expand: (title: string, ...content: Adf[]): Adf => ({
    type: "expand",
    attrs: { title },
    content,
  }),
};
